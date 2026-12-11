import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import { LRUCache } from 'lru-cache';
import moment, { Moment } from 'moment';
import { DataSource, Repository } from 'typeorm';
import { TokenHolder } from '@/tokens/entities/token-holders.entity';
import { Token } from '@/tokens/entities/token.entity';
import { Transaction } from '@/transactions/entities/transaction.entity';
import { AeSdkService } from '@/ae/ae-sdk.service';
import { CoinGeckoService } from '@/ae/coin-gecko.service';
import { CoinHistoricalPriceService } from '@/ae-pricing/services/coin-historical-price.service';
import { ACTIVE_NETWORK, AETERNITY_COIN_ID } from '@/configs';
import { TOTAL_BLOCKS_TO_HAVE_STABLE_DATA } from '@/configs/constants';
import { toAe } from '@aeternity/aepp-sdk';
import { batchTimestampToAeHeight } from '@/utils/getBlochHeight';
import {
  BclPnlService,
  DailyPnlWindow,
  TokenPnlResult,
} from './bcl-pnl.service';
import { fetchJson } from '@/utils/common';
import { mapWithConcurrency } from '@/utils/concurrency.util';

// Each point costs a PnL window (and on history a height lookup and an AE node
// call), so a longer range gets a wider step instead of more points.
export const MAX_SERIES_POINTS = 1000;

/** Multiplies `interval` by the smallest whole factor that keeps the range within MAX_SERIES_POINTS. */
function capSeriesInterval(
  startMs: number,
  endMs: number,
  interval: number,
): number {
  const factor = Math.ceil(
    (endMs - startMs) / 1000 / interval / (MAX_SERIES_POINTS - 1),
  );
  return Number.isFinite(factor) && factor > 1 ? interval * factor : interval;
}

export interface PortfolioHistorySnapshot {
  timestamp: Moment | Date;
  block_height: number;
  tokens_value_ae: number;
  tokens_value_usd: number;
  total_value_ae: number;
  total_value_usd: number;
  ae_balance: number;
  usd_balance: number;
  ae_price: number;
  version: number;
  total_pnl?: {
    percentage: number;
    invested: {
      ae: number;
      usd: number;
    };
    current_value: {
      ae: number;
      usd: number;
    };
    gain: {
      ae: number;
      usd: number;
    };
    range?: {
      from: Moment | Date | null;
      to: Moment | Date;
    };
  };
  tokens_pnl?: Record<
    string,
    {
      current_unit_price: {
        ae: number;
        usd: number;
      };
      percentage: number;
      invested: {
        ae: number;
        usd: number;
      };
      current_value: {
        ae: number;
        usd: number;
      };
      gain: {
        ae: number;
        usd: number;
      };
    }
  >;
}

export interface GetPortfolioHistoryOptions {
  startDate?: Moment;
  endDate?: Moment;
  interval?: number; // seconds, default 86400 (daily)
  convertTo?:
    'ae' | 'usd' | 'eur' | 'aud' | 'brl' | 'cad' | 'chf' | 'gbp' | 'xau';
  includePnl?: boolean; // Whether to include PNL data
  useRangeBasedPnl?: boolean; // If true, calculate PNL for range between timestamps; if false, use all previous transactions
  includeTokensPnl?: boolean; // Whether to include per-token PNL breakdown (large payload)
}

export interface PnlDataPoint {
  timestamp: Moment;
  gain: { ae: number; usd: number };
}

export interface GetPnlTimeSeriesOptions {
  startDate?: Moment;
  endDate?: Moment;
  /** Seconds between data points. Defaults to 86400 (daily). */
  interval?: number;
}

@Injectable()
export class PortfolioService {
  private readonly logger = new Logger(PortfolioService.name);
  private readonly snapshotConcurrency = 15;
  /**
   * Balance granularity bucket size in key blocks.
   * Block heights are floored to the nearest multiple of this value before
   * calling getBalance, so that snapshots within the same 300-block window
   * (~15 hours) share a single AE node lookup instead of each making a
   * separate slow historical-state request. The newest snapshot is read at
   * its own height instead, see getNewestBalance.
   */
  private readonly BALANCE_BUCKET_SIZE = 300;
  /** Balances at settled heights never change, so every request can reuse them. */
  private readonly settledBalances = new LRUCache<string, string>({
    max: 20_000,
  });
  private readonly accountPubkeyPointerKey = 'account_pubkey';

  constructor(
    @InjectRepository(TokenHolder)
    private readonly tokenHolderRepository: Repository<TokenHolder>,
    @InjectRepository(Token)
    private readonly tokenRepository: Repository<Token>,
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly aeSdkService: AeSdkService,
    private readonly coinGeckoService: CoinGeckoService,
    private readonly coinHistoricalPriceService: CoinHistoricalPriceService,
    private readonly bclPnlService: BclPnlService,
  ) {}

  async getPortfolioHistory(
    address: string,
    options: GetPortfolioHistoryOptions = {},
  ): Promise<PortfolioHistorySnapshot[]> {
    const {
      startDate,
      endDate,
      interval = 86400, // Default daily (24 hours)
      includePnl = false,
      useRangeBasedPnl = false,
      includeTokensPnl = false,
    } = options;

    // Calculate date range
    // Don't add extra day if endDate is explicitly provided - use it as-is
    // Only add 1 day if no endDate is provided (for default 90-day range)
    const now = moment();
    const requestedEnd = endDate || now;
    const end = endDate
      ? moment(requestedEnd) // Use exact end date if provided
      : moment(requestedEnd).add(1, 'day'); // Add 1 day only for default range
    const start = startDate || moment().subtract(90, 'days'); // Default to last 90 days

    // Cap end date to current time to avoid generating future timestamps
    const cappedEnd = moment.min(end, now);

    const defaultInterval = 86400; // Default daily (24 hours)
    const safeInterval = capSeriesInterval(
      start.valueOf(),
      cappedEnd.valueOf(),
      interval > 0 ? interval : defaultInterval,
    );

    // Generate timestamp intervals
    const timestamps: Moment[] = [];
    const current = moment(start);
    const maxIterations = 100000; // Safety limit to prevent infinite loops
    let iterations = 0;
    const endTimestamp = cappedEnd.valueOf();

    while (current.valueOf() <= endTimestamp) {
      if (iterations >= maxIterations) {
        this.logger.error(
          `Timestamp generation exceeded max iterations (${maxIterations}), stopping to prevent infinite loop`,
        );
        break;
      }

      // Don't generate timestamps in the future
      if (current.valueOf() > now.valueOf()) {
        break;
      }

      timestamps.push(moment(current));
      const previousTimestamp = current.valueOf();
      current.add(safeInterval, 'seconds');
      iterations++;

      // Additional safety check: if current didn't advance, break
      if (current.valueOf() <= previousTimestamp) {
        this.logger.error(
          `Timestamp generation stalled, current timestamp did not advance (${current.valueOf()} <= ${previousTimestamp}). Stopping to prevent infinite loop.`,
        );
        break;
      }
    }

    const targetTimestamps = timestamps.map((t) => t.valueOf());
    const [{ aePriceHistory, currentAePrice }, resolvedAddress, heightMap] =
      await Promise.all([
        this.loadAePriceHistory(start, end, now),
        this.resolveAccountAddress(address),
        // Resolve all block heights in a single batch query against the local
        // key_blocks table. Any timestamps not covered by the table (sync gaps)
        // fall back to the transactions table.
        batchTimestampToAeHeight(targetTimestamps, this.dataSource),
      ]);
    // Build the ordered block-height array.  If a timestamp was not resolved by
    // either key_blocks or transactions (extremely rare — would require a gap in
    // both tables), propagate the nearest already-resolved height rather than
    // silently falling back to 0 (genesis block), which would produce wrong
    // balances and PNL for that snapshot.
    let lastKnownHeight = 0;
    const blockHeights = targetTimestamps.map((ts) => {
      const h = heightMap.get(ts);
      if (h !== undefined) {
        lastKnownHeight = h;
        return h;
      }
      this.logger.warn(
        `[batchTimestampToAeHeight] Could not resolve block height for ts=${ts}; ` +
          `using nearest known height ${lastKnownHeight}`,
      );
      return lastKnownHeight;
    });
    const uniqueBlockHeights = [...new Set(blockHeights)];

    // Build per-day windows for the daily PnL calendar.
    // Each snapshot's window covers [previousTimestamp, currentTimestamp).
    // The first snapshot gets a zero-width window (dayStart === snapshotTs)
    // so it naturally returns 0 gain since no sells can fall in an empty range.
    const dailyWindows: DailyPnlWindow[] = timestamps.map((ts, i) => ({
      snapshotTs: ts.valueOf(),
      dayStartTs: i > 0 ? timestamps[i - 1].valueOf() : ts.valueOf(),
    }));

    // Pre-compute PNL for all unique block heights in one batch call instead
    // of per-snapshot SQL calls.
    const [pnlMap, dailyPnlMap] = await Promise.all([
      this.bclPnlService.calculateTokenPnlsBatch(
        resolvedAddress,
        uniqueBlockHeights,
        // With range PnL, tokens_pnl comes from the daily map instead.
        includePnl && includeTokensPnl && !useRangeBasedPnl,
      ),
      includePnl && useRangeBasedPnl
        ? this.bclPnlService.calculateDailyPnlBatch(
            resolvedAddress,
            dailyWindows,
          )
        : Promise.resolve(undefined as Map<number, TokenPnlResult> | undefined),
    ]);
    const emptyPnl: TokenPnlResult = {
      pnls: {},
      totalCostBasisAe: 0,
      totalCostBasisUsd: 0,
      totalCurrentValueAe: 0,
      totalCurrentValueUsd: 0,
      totalGainAe: 0,
      totalGainUsd: 0,
    };

    const balanceCache = new Map<number, Promise<string>>();
    let newestBalance: Promise<string> | undefined;
    // Heights come from indexed blocks and transactions, so the highest is at or below the tip.
    const newestHeight = blockHeights.reduce(
      (max, height) => Math.max(max, height),
      0,
    );
    const settledHeight = newestHeight - TOTAL_BLOCKS_TO_HAVE_STABLE_DATA;
    const data = await mapWithConcurrency(
      timestamps,
      this.snapshotConcurrency,
      async (timestamp, index) => {
        const price = this.findClosestHistoricalPrice(
          aePriceHistory,
          timestamp.valueOf(),
          currentAePrice?.usd || 0,
        );
        const blockHeight = blockHeights[index];

        // The newest snapshot is read at its own height, older ones once per balance
        // bucket; settled buckets reuse earlier requests' reads.
        const aeBalancePromise =
          blockHeight === newestHeight
            ? (newestBalance ??= this.getNewestBalance(
                balanceCache,
                resolvedAddress,
                blockHeight,
                settledHeight,
              ))
            : this.getCachedBalance(
                balanceCache,
                resolvedAddress,
                blockHeight,
                settledHeight,
              );

        const tokensPnl = pnlMap.get(blockHeight) ?? emptyPnl;

        // Daily PnL is keyed by snapshot timestamp (ms), giving each day its
        // own isolated sell window regardless of block height deduplication.
        const rangeBasedPnl =
          useRangeBasedPnl && includePnl
            ? (dailyPnlMap?.get(timestamp.valueOf()) ?? undefined)
            : undefined;

        const aeBalance = await aeBalancePromise;
        const balance = Number(toAe(aeBalance));

        // Use current value of tokens owned (from cumulative PNL service call)
        // This gives the actual current value: current holdings * current unit price
        // Token values must always be cumulative - all tokens owned at this block height
        const tokensValue = tokensPnl.totalCurrentValueAe;
        const tokensValueUsd = tokensPnl.totalCurrentValueUsd;

        const result: PortfolioHistorySnapshot = {
          timestamp,
          block_height: blockHeight,
          tokens_value_ae: tokensValue,
          tokens_value_usd: tokensValueUsd,
          total_value_ae: balance + tokensValue,
          total_value_usd: (balance + tokensValue) * price,
          ae_balance: balance,
          usd_balance: balance * price,
          ae_price: price,
          version: 1,
        };

        // Include PNL data only if requested
        if (includePnl) {
          // Use range-based PNL if available, otherwise use cumulative PNL
          // Token values (tokens_value_ae, tokens_value_usd) always use cumulative tokensPnl
          // PNL fields (invested, gain, percentage) use rangeBasedPnl when range-based PNL is enabled
          const pnlData = rangeBasedPnl || tokensPnl;

          // Calculate total PNL percentage
          const totalPnlPercentage =
            pnlData.totalCostBasisAe > 0
              ? (pnlData.totalGainAe / pnlData.totalCostBasisAe) * 100
              : 0;

          result.total_pnl = {
            percentage: totalPnlPercentage,
            invested: {
              ae: pnlData.totalCostBasisAe,
              usd: pnlData.totalCostBasisUsd,
            },
            current_value: {
              ae: pnlData.totalCurrentValueAe,
              usd: pnlData.totalCurrentValueUsd,
            },
            gain: {
              ae: pnlData.totalGainAe,
              usd: pnlData.totalGainUsd,
            },
          };

          // Only include range information when using range-based PnL
          if (useRangeBasedPnl) {
            // Each snapshot shows PnL for its own day window:
            // from the previous snapshot timestamp (or null for the first) to this snapshot.
            const rangeFrom = index === 0 ? null : timestamps[index - 1];
            const rangeTo = timestamp;
            result.total_pnl.range = {
              from: rangeFrom,
              to: rangeTo,
            };
          }

          if (includeTokensPnl) {
            result.tokens_pnl = pnlData.pnls;
          }
        }

        return result;
      },
    );

    return data;
  }

  /**
   * Latest portfolio value only — no historical series.
   *
   * Callers polling for a live ticker (e.g. every 30-60s) previously had to
   * hit `getPortfolioHistory`, which generates a full timestamp range and
   * batch-resolves block heights against the indexed key blocks. This reads
   * the current height/balance directly instead.
   */
  async getCurrentPortfolioValue(
    address: string,
    convertTo: 'ae' | 'usd' = 'ae',
  ): Promise<{ value: number; timestamp: Date }> {
    const resolvedAddress = await this.resolveAccountAddress(address);

    // Settled, not all-or-nothing: two dependencies here, and one catch
    // would report whichever of them broke as the other.
    const [balanceResult, heightResult, priceResult] = await Promise.allSettled(
      [
        this.aeSdkService.sdk.getBalance(resolvedAddress as any),
        this.aeSdkService.sdk.getHeight(),
        this.coinGeckoService.getPriceData(new BigNumber(1)),
      ],
    );

    if (
      balanceResult.status === 'rejected' ||
      heightResult.status === 'rejected'
    ) {
      const reason =
        balanceResult.status === 'rejected'
          ? balanceResult.reason
          : (heightResult as PromiseRejectedResult).reason;
      this.logger.warn(
        `Failed to reach the AE node for ${resolvedAddress}`,
        reason instanceof Error ? reason.stack : String(reason),
      );
      throw new ServiceUnavailableException(
        'Unable to reach the AE node right now, please try again',
      );
    }

    const aeBalance = balanceResult.value;
    const currentHeight = heightResult.value;
    const currentAePrice =
      priceResult.status === 'fulfilled' ? priceResult.value : undefined;

    // Only `usd` needs a price, and pricing degrades to null rather than
    // throwing -- without this, `|| 0` values the whole AE balance at zero.
    if (convertTo === 'usd' && currentAePrice?.usd == null) {
      this.logger.warn(
        `No AE/USD rate available for ${resolvedAddress}`,
        priceResult.status === 'rejected'
          ? priceResult.reason instanceof Error
            ? priceResult.reason.stack
            : String(priceResult.reason)
          : 'pricing returned no usd rate',
      );
      throw new ServiceUnavailableException(
        'Unable to price AE in USD right now, please try again',
      );
    }

    // getBalance reflects the chain tip *inclusive* of the current block, but
    // the holdings aggregation uses `tx.block_height < snapshot_height` (strict).
    // Passing `currentHeight` would omit trades mined in the current block from
    // token holdings while their AE effect is already in the balance, so a poll
    // right after latest-block activity would be inconsistent. Use
    // `currentHeight + 1` so `block_height < currentHeight + 1` includes the
    // current block; the price lateral joins (`block_height <= snapshot_height`)
    // are unaffected since no rows exist above currentHeight yet.
    const holdingsHeight = currentHeight + 1;
    const tokensPnl = await this.bclPnlService.calculateTokenPnls(
      resolvedAddress,
      holdingsHeight,
    );

    const balance = Number(toAe(aeBalance));
    const price = currentAePrice?.usd || 0;
    const totalValueAe = balance + tokensPnl.totalCurrentValueAe;
    const totalValueUsd = balance * price + tokensPnl.totalCurrentValueUsd;

    return {
      value: convertTo === 'usd' ? totalValueUsd : totalValueAe,
      timestamp: new Date(),
    };
  }

  /**
   * Lightweight PnL time-series for charting.
   *
   * Only runs `calculateDailyPnlBatch` (one SQL query). Skips block-height
   * resolution, cumulative PnL, and AE-node balance calls — making it
   * significantly faster than `getPortfolioHistory` for sparkline use-cases.
   *
   * Each data point contains the realized gain for its own isolated window
   * [previousTimestamp, currentTimestamp), keyed by `created_at` on the
   * transactions (same as the daily PnL calendar).
   */
  async getPnlTimeSeries(
    address: string,
    options: GetPnlTimeSeriesOptions = {},
  ): Promise<PnlDataPoint[]> {
    const { startDate, endDate, interval = 86400 } = options;

    const now = moment();
    const start = startDate ?? moment().subtract(30, 'days');
    const end = endDate ? moment(endDate) : now;
    const cappedEnd = moment.min(end, now);
    const safeInterval = capSeriesInterval(
      start.valueOf(),
      cappedEnd.valueOf(),
      interval > 0 ? interval : 86400,
    );

    const timestamps: Moment[] = [];
    const current = moment(start);
    const endMs = cappedEnd.valueOf();
    while (current.valueOf() <= endMs && timestamps.length < 10000) {
      if (current.valueOf() > now.valueOf()) break;
      timestamps.push(moment(current));
      const prev = current.valueOf();
      current.add(safeInterval, 'seconds');
      if (current.valueOf() <= prev) break;
    }

    if (timestamps.length === 0) return [];

    const resolvedAddress = await this.resolveAccountAddress(address);

    const windows: DailyPnlWindow[] = timestamps.map((ts, i) => ({
      snapshotTs: ts.valueOf(),
      dayStartTs: i > 0 ? timestamps[i - 1].valueOf() : ts.valueOf(),
    }));

    const pnlMap = await this.bclPnlService.calculateDailyPnlBatch(
      resolvedAddress,
      windows,
    );

    return timestamps.map((ts) => {
      const pnl = pnlMap.get(ts.valueOf());
      return {
        timestamp: ts,
        gain: {
          ae: pnl?.totalGainAe ?? 0,
          usd: pnl?.totalGainUsd ?? 0,
        },
      };
    });
  }

  async resolveAccountAddress(address: string): Promise<string> {
    if (!address || address.startsWith('ak_') || !address.includes('.')) {
      return address;
    }

    try {
      const response = await fetchJson<{
        owner?: string;
        pointers?: Array<{
          key?: string;
          encoded_key?: string;
          id?: string;
        }>;
      }>(`${ACTIVE_NETWORK.url}/v3/names/${encodeURIComponent(address)}`);

      const accountPointer = response?.pointers?.find(
        (pointer) =>
          pointer?.key === this.accountPubkeyPointerKey &&
          typeof pointer.id === 'string' &&
          pointer.id.startsWith('ak_'),
      )?.id;

      if (accountPointer) {
        return accountPointer;
      }

      if (response?.owner?.startsWith('ak_')) {
        return response.owner;
      }
    } catch (error) {
      this.logger.warn(
        `Failed to resolve account reference ${address}, falling back to raw value`,
        error instanceof Error ? error.stack : String(error),
      );
    }

    return address;
  }

  private async loadAePriceHistory(
    start: Moment,
    end: Moment,
    now: Moment,
  ): Promise<{
    aePriceHistory: Array<[number, number]>;
    currentAePrice: Awaited<ReturnType<CoinGeckoService['getPriceData']>>;
  }> {
    // Query the local coin_historical_prices table first (populated by the
    // background CoinGecko sync). Only fall back to the live CoinGecko API
    // when the DB has no data for the needed range.
    // Extend start backward a few days so the first snapshot always has a price
    // data point at or before it, even when the range starts close to midnight.
    const priceRangeStartMs = start.clone().subtract(3, 'days').valueOf();
    const priceRangeEndMs = end.valueOf();

    const [dbPriceRows, currentAePrice] = await Promise.all([
      this.coinHistoricalPriceService.getHistoricalPriceData(
        AETERNITY_COIN_ID,
        'usd',
        priceRangeStartMs,
        priceRangeEndMs,
      ),
      this.coinGeckoService.getPriceData(new BigNumber(1)),
    ]);

    let aePriceHistory: Array<[number, number]>;
    if (dbPriceRows.length > 0) {
      // DB data sorted ascending — reverse to match the descending order
      // expected by findClosestHistoricalPrice.
      aePriceHistory = dbPriceRows.reverse();
    } else {
      const daysNeeded = Math.ceil(now.diff(start, 'days', true)) + 3;
      const days = Math.min(365, Math.max(7, daysNeeded));
      aePriceHistory = await this.coinGeckoService
        .getHistoricalPrice(AETERNITY_COIN_ID, 'usd', days, 'daily')
        .then((prices) => prices.sort((a, b) => b[0] - a[0]));
    }

    return { aePriceHistory, currentAePrice };
  }

  private getCachedBalance(
    cache: Map<number, Promise<string>>,
    address: string,
    blockHeight: number,
    settledHeight: number,
  ): Promise<string> {
    // Snap to the nearest lower multiple of BALANCE_BUCKET_SIZE so that
    // all block heights within the same 300-block window share one AE node
    // call instead of each issuing a slow historical-state lookup.
    // e.g. heights 900–1199 all use height 900; heights 1200–1499 use 1200.
    const bucketHeight =
      Math.floor(blockHeight / this.BALANCE_BUCKET_SIZE) *
      this.BALANCE_BUCKET_SIZE;

    const cached = cache.get(bucketHeight);
    if (cached) {
      return cached;
    }

    const settledKey =
      bucketHeight <= settledHeight ? `${address}:${bucketHeight}` : undefined;
    const settled = settledKey
      ? this.settledBalances.get(settledKey)
      : undefined;
    if (settled !== undefined) {
      const promise = Promise.resolve(settled);
      cache.set(bucketHeight, promise);
      return promise;
    }

    const promise = this.aeSdkService.sdk
      .getBalance(address as any, { height: bucketHeight } as any)
      .then((balance) => {
        if (settledKey) this.settledBalances.set(settledKey, balance);
        return balance;
      })
      .catch((error) => this.balanceReadFailed(address, bucketHeight, error));
    cache.set(bucketHeight, promise);
    return promise;
  }

  /**
   * A bucket start can be 299 blocks (~15 h) behind the token holdings beside
   * it, so the value shown as current would miss recent AE transfers and count
   * a fresh trade's tokens without its AE. The newest height is never settled,
   * so this read is not cached across requests.
   */
  private getNewestBalance(
    cache: Map<number, Promise<string>>,
    address: string,
    blockHeight: number,
    settledHeight: number,
  ): Promise<string> {
    return this.aeSdkService.sdk
      .getBalance(address as any, { height: blockHeight } as any)
      .catch((error) => {
        // The node can be a block behind the indexed key blocks and answer
        // 404 "Height not available". Fall back to the older answer at the
        // previous block's bucket, which never asks for this height again.
        if ((error as { statusCode?: number })?.statusCode === 404) {
          return this.getCachedBalance(
            cache,
            address,
            blockHeight - 1,
            settledHeight,
          );
        }
        return this.balanceReadFailed(address, blockHeight, error);
      });
  }

  private balanceReadFailed(
    address: string,
    height: number,
    error: unknown,
  ): never {
    this.logger.warn(
      `Failed to fetch balance for ${address} at height ${height}`,
      error instanceof Error ? error.stack : String(error),
    );
    throw new ServiceUnavailableException(
      'Unable to reach the AE node right now, please try again',
    );
  }

  private findClosestHistoricalPrice(
    priceHistory: Array<[number, number]>,
    targetTimestampMs: number,
    fallbackPrice: number,
  ): number {
    let left = 0;
    let right = priceHistory.length - 1;
    let closestPrice = fallbackPrice;

    // CoinGecko history is sorted descending by timestamp, so we binary search
    // for the newest sample that is still at or before the target timestamp.
    while (left <= right) {
      const middle = Math.floor((left + right) / 2);
      const [priceTimeMs, price] = priceHistory[middle];
      if (priceTimeMs <= targetTimestampMs) {
        closestPrice = price;
        right = middle - 1;
      } else {
        left = middle + 1;
      }
    }

    return closestPrice;
  }
}
