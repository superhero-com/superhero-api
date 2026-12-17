import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, MoreThan, Not, Repository } from 'typeorm';
import { SyncState } from '@/mdw-sync/entities/sync-state.entity';
import { Token } from '@/tokens/entities/token.entity';
import { TokensService } from '@/tokens/tokens.service';
import { MAX_TOKENS_TO_CHECK_WITHOUT_HOLDERS } from '@/configs/constants';
import { ACTIVE_NETWORK } from '@/configs/network';
import { fetchJson } from '@/utils/common';
import { BalanceIndexerService } from './balance-indexer.service';
import { EligibilityService } from './eligibility.service';

interface LatestSaleTx {
  hash: string;
  height: number;
}

@Injectable()
export class StaleTokenSyncService {
  private readonly logger = new Logger(StaleTokenSyncService.name);
  private running = false;
  private cursor = '';
  private repairCursor = '';

  constructor(
    @InjectRepository(Token)
    private readonly tokenRepo: Repository<Token>,
    private readonly tokensService: TokensService,
    private readonly balanceIndexer: BalanceIndexerService,
    private readonly eligibility: EligibilityService,
    @InjectRepository(SyncState)
    private readonly syncStateRepo: Repository<SyncState>,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async sweep(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      const { scanned, healed } = await this.runOnce();
      if (scanned > 0) {
        this.logger.log(
          `stale-token sweep: scanned ${scanned}, healed ${healed}`,
        );
      }
    } catch (error: any) {
      this.logger.error(
        `stale-token sweep failed: ${error?.message ?? error}`,
        error?.stack,
      );
    } finally {
      this.running = false;
    }
  }

  async runOnce(): Promise<{ scanned: number; healed: number }> {
    const limit = MAX_TOKENS_TO_CHECK_WITHOUT_HOLDERS;
    const [tokens, repairs] = await Promise.all([
      this.readBatch(this.cursor, limit, false),
      this.readBatch(this.repairCursor, limit, true),
    ]);
    this.cursor = tokens.length === limit ? tokens[limit - 1].sale_address : '';
    this.repairCursor =
      repairs.length === limit ? repairs[limit - 1].sale_address : '';

    let healed = 0;
    for (const token of [...tokens, ...repairs]) {
      try {
        if (await this.reconcileToken(token)) {
          healed++;
        }
      } catch (error: any) {
        this.logger.error(
          `reconcileToken(${token.sale_address}) failed: ${error?.message ?? error}`,
        );
      }
    }

    return { scanned: tokens.length + repairs.length, healed };
  }

  private readBatch(cursor: string, take: number, pending: boolean) {
    return this.tokenRepo.find({
      select: {
        sale_address: true,
        last_tx_hash: true,
        last_sync_block_height: true,
        holder_trade_version: true,
        holder_repair_id: true,
      },
      where: {
        sale_address: MoreThan(cursor),
        ...(pending
          ? { holder_repair_id: Not(IsNull()) }
          : { has_nostr_room: true, holder_repair_id: IsNull() }),
      },
      order: { sale_address: 'ASC' },
      take,
    });
  }

  async reconcileToken(token: Token): Promise<boolean> {
    const latest = await this.getLatestSaleTx(token.sale_address);
    if (
      !latest ||
      latest.height < (token.last_sync_block_height ?? -1) ||
      (!token.holder_repair_id && latest.hash === token.last_tx_hash)
    ) {
      return false;
    }

    const repairId = randomUUID();
    const claimed = await this.tokenRepo.update(
      {
        sale_address: token.sale_address,
        holder_repair_id: token.holder_repair_id ?? IsNull(),
      },
      { holder_repair_id: repairId },
    );
    if (!claimed.affected) {
      return false;
    }

    // A live trade can advance the cursor without resolving the missed trade.
    const expectedToken = {
      sale_address: token.sale_address,
      holder_repair_id: repairId,
      holder_trade_version: token.holder_trade_version,
      last_tx_hash: token.last_tx_hash ?? IsNull(),
      last_sync_block_height: token.last_sync_block_height ?? IsNull(),
    };
    // The chain read below includes every generation before the current tip,
    // so balances last written below it, transfers included, are replaced.
    const tip = (await this.syncStateRepo.findOneBy({ id: 'global' }))
      ?.tip_height;
    const snapshotHeight = Math.max(latest.height, (tip ?? 0) - 1);
    const result = await this.tokensService.loadAndSaveTokenHoldersFromMdw(
      token.sale_address as Parameters<
        TokensService['loadAndSaveTokenHoldersFromMdw']
      >[0],
      {
        expectedToken,
        write: (manager, aex9Address) =>
          this.balanceIndexer.applyHolderSnapshot(
            aex9Address,
            snapshotHeight,
            manager,
          ),
      },
    );
    if (!result || result === 'retry') {
      return false;
    }

    await this.eligibility.recomputeRoomFromHolders(token.sale_address);
    const completed = await this.tokenRepo.update(expectedToken, {
      holder_repair_id: null,
      last_sync_block_height: latest.height,
      last_tx_hash: latest.hash,
    });
    return completed.affected > 0;
  }

  private async getLatestSaleTx(
    saleAddress: string,
  ): Promise<LatestSaleTx | null> {
    try {
      const query = new URLSearchParams({
        direction: 'backward',
        limit: '1',
        type: 'contract_call',
        contract: saleAddress,
      }).toString();
      const response = await fetchJson(
        `${ACTIVE_NETWORK.middlewareUrl}/v3/transactions?${query}`,
      );
      const tx = response?.data?.[0];
      if (!tx?.hash || typeof tx.block_height !== 'number') {
        return null;
      }
      return { hash: tx.hash, height: tx.block_height };
    } catch (error: any) {
      this.logger.warn(
        `getLatestSaleTx(${saleAddress}) failed: ${error?.message ?? error}`,
      );
      return null;
    }
  }
}
