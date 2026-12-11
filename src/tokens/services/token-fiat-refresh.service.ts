import { AePricingService } from '@/ae-pricing/ae-pricing.service';
import { CURRENCIES } from '@/configs';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import { Repository } from 'typeorm';
import { IPriceDto } from '../dto/price.dto';
import { Token } from '../entities/token.entity';
import { TokenWebsocketGateway } from '../token-websocket.gateway';

interface StoredAmounts {
  sale_address: string;
  price: string;
  sell_price: string;
  market_cap: string;
}

export interface FiatRefreshResult {
  written: number;
  skipped: number;
  stoppedEarly: boolean;
}

/**
 * Rewrites every token's fiat fields from its stored AE amounts. The daily
 * full re-read did this as a side effect; with only touched tokens re-read,
 * the rest would keep yesterday's rates.
 */
@Injectable()
export class TokenFiatRefreshService {
  private readonly logger = new Logger(TokenFiatRefreshService.name);
  // Each written token is broadcast to every open web tab, as the full
  // re-read did over its hours-long run.
  static readonly SPREAD_MS = 60 * 60_000;
  private static readonly BATCH_SIZE = 500;
  private running = false;

  constructor(
    @InjectRepository(Token)
    private readonly tokensRepository: Repository<Token>,
    private readonly aePricingService: AePricingService,
    private readonly tokenWebsocketGateway: TokenWebsocketGateway,
  ) {}

  /** `null` when another run is in progress or the rates are incomplete. */
  async refreshAll(
    spreadMs = TokenFiatRefreshService.SPREAD_MS,
  ): Promise<FiatRefreshResult | null> {
    if (this.running) {
      return null;
    }
    this.running = true;
    try {
      const probe = await this.aePricingService.getPriceData(new BigNumber(1));
      if (!this.isComplete(probe)) {
        this.logger.error('TokenFiatRefresh: skipped, rates are incomplete');
        return null;
      }

      const total = await this.tokensRepository.count();
      const startedAt = Date.now();
      const result: FiatRefreshResult = {
        written: 0,
        skipped: 0,
        stoppedEarly: false,
      };
      let processed = 0;
      let cursor = '';
      for (;;) {
        const rows: StoredAmounts[] = await this.tokensRepository.query(
          `SELECT sale_address, price, sell_price, market_cap
           FROM token
           WHERE sale_address > $1
           ORDER BY sale_address
           LIMIT $2`,
          [cursor, TokenFiatRefreshService.BATCH_SIZE],
        );
        if (!rows.length) {
          break;
        }
        for (const row of rows) {
          const written = await this.refreshToken(row);
          if (written === null) {
            this.logger.error(
              'TokenFiatRefresh: stopped, rates became incomplete',
            );
            result.stoppedEarly = true;
            return result;
          }
          if (written) result.written++;
          else result.skipped++;
        }
        cursor = rows[rows.length - 1].sale_address;
        processed += rows.length;
        const dueAt =
          startedAt + (spreadMs * Math.min(processed, total)) / (total || 1);
        if (dueAt > Date.now()) {
          await this.wait(dueAt - Date.now());
        }
      }
      this.logger.warn(
        `TokenFiatRefresh: wrote ${result.written}, skipped ${result.skipped} of ${processed} tokens in ${Math.round((Date.now() - startedAt) / 60_000)} min`,
      );
      return result;
    } finally {
      this.running = false;
    }
  }

  /** `null` when a rate is missing, false when the row changed meanwhile. */
  private async refreshToken(row: StoredAmounts): Promise<boolean | null> {
    const price = new BigNumber(row.price);
    const sell_price = new BigNumber(row.sell_price);
    const market_cap = new BigNumber(row.market_cap);
    const [price_data, sell_price_data, market_cap_data] = await Promise.all([
      this.aePricingService.getPriceData(price),
      this.aePricingService.getPriceData(sell_price),
      this.aePricingService.getPriceData(market_cap),
    ]);
    if (
      ![price_data, sell_price_data, market_cap_data].every((priceData) =>
        this.isComplete(priceData),
      )
    ) {
      return null;
    }

    // JSON.stringify is how TypeORM stores json columns, so the text matches
    // what a full re-read would store at the same rates. The amount guard
    // keeps a trade refresh that landed meanwhile.
    const [, affected] = await this.tokensRepository.query(
      `UPDATE token
       SET price_data = $2::json, sell_price_data = $3::json, market_cap_data = $4::json
       WHERE sale_address = $1
         AND price = $5::numeric
         AND sell_price = $6::numeric
         AND market_cap = $7::numeric`,
      [
        row.sale_address,
        JSON.stringify(price_data),
        JSON.stringify(sell_price_data),
        JSON.stringify(market_cap_data),
        row.price,
        row.sell_price,
        row.market_cap,
      ],
    );
    if (!affected) {
      return false;
    }
    this.tokenWebsocketGateway.handleTokenUpdated({
      sale_address: row.sale_address,
      data: {
        price,
        sell_price,
        market_cap,
        price_data,
        sell_price_data,
        market_cap_data,
      },
    });
    return true;
  }

  private isComplete(priceData: IPriceDto): boolean {
    const values = priceData as unknown as Record<string, unknown> | null;
    return CURRENCIES.every(({ code }) => values?.[code] != null);
  }

  protected wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
