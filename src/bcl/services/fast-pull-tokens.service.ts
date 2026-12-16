import { CommunityFactoryService } from '@/ae/community-factory.service';
import {
  MAX_RETRIES_WHEN_REQUEST_FAILED,
  TOTAL_BLOCKS_TO_HAVE_STABLE_DATA,
  WAIT_TIME_WHEN_REQUEST_FAILED,
} from '@/configs/constants';
import { ACTIVE_NETWORK } from '@/configs/network';
import { Token } from '@/tokens/entities/token.entity';
import { IPullTokenInfoQueue } from '@/tokens/queues/pull-token-info.queue';
import {
  PULL_TOKEN_INFO_QUEUE,
  SYNC_TOKEN_HOLDERS_QUEUE,
} from '@/tokens/queues/constants';
import { TokenFiatRefreshService } from '@/tokens/services/token-fiat-refresh.service';
import {
  ShadowHit,
  TokenRefreshStateService,
} from '@/tokens/services/token-refresh-state.service';
import { TokensService } from '@/tokens/tokens.service';
import { TOKEN_REFRESH_SHADOW_LOG } from '@/tokens/utils/token-refresh-compare.util';
import { getTokenRefreshMode } from '@/tokens/utils/token-refresh-mode.util';
import { TransactionService } from '@/transactions/services/transaction.service';
import { SyncState } from '@/mdw-sync/entities/sync-state.entity';
import { fetchJson, resolveMiddlewareNextUrlSafely } from '@/utils/common';
import { InjectQueue } from '@nestjs/bull';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CommunityFactory } from 'bctsl-sdk';
import { Queue } from 'bull';
import camelcaseKeysDeep from 'camelcase-keys-deep';
import {
  TokenTouchScanService,
  TouchScanResult,
} from './token-touch-scan.service';

type CreateTxHandler = (transaction: any) => Promise<Token | null>;

type ScanSummary = TouchScanResult & { window: string };

const TOKEN_REFRESH_CHANGED_LOG = 'TokenRefreshChanged';

const describeScan = (scan: ScanSummary): string =>
  `scan ${scan.window} complete=${scan.complete} pages=${scan.pages} addresses=${scan.addresses} marked=${scan.marked}`;

const MAX_LOGGED_MISSES = 50;

@Injectable()
export class FastPullTokensService {
  pullingTokens = false;
  factoryContract: CommunityFactory;
  private readonly logger = new Logger(FastPullTokensService.name);
  private static readonly QUEUE_BATCH_SIZE = 1_000;
  private static readonly ROTATION_DAYS = 30;

  constructor(
    private readonly tokensService: TokensService,
    private communityFactoryService: CommunityFactoryService,
    private readonly transactionService: TransactionService,
    @InjectRepository(SyncState)
    private syncStateRepository: Repository<SyncState>,

    @InjectQueue(SYNC_TOKEN_HOLDERS_QUEUE)
    private readonly pullTokenHoldersQueue: Queue,

    @InjectQueue(PULL_TOKEN_INFO_QUEUE)
    private readonly pullTokenInfoQueue: Queue<IPullTokenInfoQueue>,

    private readonly tokenRefreshState: TokenRefreshStateService,
    private readonly tokenTouchScanService: TokenTouchScanService,
    private readonly tokenFiatRefreshService: TokenFiatRefreshService,
  ) {
    //
  }

  onModuleInit() {
    // this.fastPullTokens();
  }

  isPullingLatestCreatedTokens = false;
  @Cron(CronExpression.EVERY_10_MINUTES)
  async pullLatestCreatedTokens() {
    // Note: Token creation is now handled by BclPlugin via MDW sync system
    // This method is kept for backward compatibility but may be removed in future
    if (this.isPullingLatestCreatedTokens) {
      return;
    }
    try {
      this.isPullingLatestCreatedTokens = true;
      const factory = await this.communityFactoryService.getCurrentFactory();

      // Get tip height from MDW sync state
      const syncState = await this.syncStateRepository.findOne({
        where: { id: 'global' },
      });
      const latestBlockNumber = syncState?.tip_height || 0;

      if (!latestBlockNumber) {
        return;
      }

      const from = latestBlockNumber - TOTAL_BLOCKS_TO_HAVE_STABLE_DATA;
      if (from < 0) {
        this.logger.error(
          `FastPullTokensService->pullLatestCreatedTokens: from is less than 0`,
        );
        this.isPullingLatestCreatedTokens = false;
        return;
      }
      const queryString = new URLSearchParams({
        direction: 'backward',
        limit: '100',
        scope: `gen:${from}-${latestBlockNumber}`,
        type: 'contract_call',
        contract: factory.address,
      }).toString();

      const url = `${ACTIVE_NETWORK.middlewareUrl}/v3/transactions?${queryString}`;
      await this.loadCreatedCommunityFromMdw(url);
    } finally {
      this.isPullingLatestCreatedTokens = false;
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_10AM)
  async fastPullTokens() {
    if (this.pullingTokens) {
      return;
    }
    this.pullingTokens = true;

    try {
      const mode = getTokenRefreshMode();
      if (mode === 'changed') {
        await this.refreshTouchedTokens();
      } else if (mode === 'shadow') {
        await this.refreshAllTokensWithScan();
      } else {
        await this.refreshAllTokens();
      }
    } catch (error: any) {
      this.logger.error(
        `FastPullTokensService->fastPullTokens: ${error.message}`,
        error.stack,
      );
    }

    this.pullingTokens = false;
  }

  /** `full` mode: re-read every token the factory created. */
  private async refreshAllTokens(): Promise<void> {
    // A later switch to another mode then starts with a full refresh rather
    // than scanning everything since this checkpoint.
    try {
      await this.tokenRefreshState.clearScannedHeight();
    } catch (error: any) {
      this.logger.error(
        `FastPullTokensService: failed to clear the scan checkpoint`,
        error?.stack,
      );
    }
    await this.clearShadowHits();
    await this.emptyTokenQueues();
    await this.replayCreateHistory((transaction) =>
      this.tokensService.createTokenFromRawTransaction(transaction),
    );
  }

  /**
   * `shadow` mode: the full re-read, plus the scan that `changed` mode relies
   * on. Each token the scan, the replay and failed reads left unmarked is
   * compared, and a change on one is kept until the next scan explains it.
   */
  private async refreshAllTokensWithScan(): Promise<void> {
    const runStart = new Date();
    let scan: ScanSummary | null = null;
    try {
      const checkpoint = await this.tokenRefreshState.scannedHeight();
      if (checkpoint === null) {
        // Nothing to compare against before the first checkpoint.
        await this.tokenRefreshState.setScannedHeight(
          await this.tokenTouchScanService.middlewareHeight(),
        );
      } else {
        scan = await this.scanSince(checkpoint);
      }
    } catch (error: any) {
      // The full re-read below still runs; only today's comparison is lost.
      this.logger.error(
        `FastPullTokensService: touched-token scan failed: ${error?.message}`,
        error?.stack,
      );
    }
    const compare = !!scan?.complete;
    // Before the replay queues the jobs that clear this scan's marks. After an
    // incomplete scan, hits wait for a complete one, whose window covers them.
    const hitsNote = compare
      ? await this.checkShadowHits(runStart)
      : 'hits not checked';

    await this.emptyTokenQueues();
    let rewritten = 0;
    await this.replayCreateHistory(async (transaction) => {
      const stored =
        await this.tokensService.storeCreateTransaction(transaction);
      if (!stored) {
        return null;
      }
      if (stored.written) {
        rewritten++;
        await this.markRewritten(stored.token.sale_address);
      }
      // A rewritten row is re-read in changed mode anyway, and comparing it
      // with chain can only raise a false alarm.
      await this.tokensService.queueTokenInfoPull(stored.token.sale_address, {
        lifo: stored.isNewToken,
        shadowCompare: compare && !stored.written,
      });
      return stored.token;
    });

    // Warn level, the lowest prod shows: zero changes must be told apart from
    // a day without a comparison.
    this.logger.warn(
      `${TOKEN_REFRESH_SHADOW_LOG}: daily run: ` +
        (scan ? describeScan(scan) : 'no scan') +
        `, ${hitsNote}, replay rewrote ${rewritten} tokens, comparing=${compare}`,
    );
  }

  /**
   * Checks earlier runs' alarms against the scan that now covers them. A
   * marked token would be re-read in changed mode; the rest are misses.
   */
  private async checkShadowHits(before: Date): Promise<string> {
    let hits: ShadowHit[];
    try {
      hits = await this.tokenRefreshState.takeShadowHits(before);
    } catch (error: any) {
      this.logger.error(
        `FastPullTokensService: failed to check the shadow hits`,
        error?.stack,
      );
      return 'hits not checked';
    }
    const missed = hits
      .filter((hit) => !hit.explained)
      .map((hit) => hit.sale_address);
    if (missed.length) {
      const listed = missed.slice(0, MAX_LOGGED_MISSES).join(', ');
      this.logger.error(
        `${TOKEN_REFRESH_SHADOW_LOG}: ${missed.length} changed tokens still unmarked after the next scan: ${listed}` +
          (missed.length > MAX_LOGGED_MISSES ? ', ...' : ''),
      );
    }
    return `hits: ${hits.length - missed.length} explained, ${missed.length} missed`;
  }

  // Outside shadow mode no scan checks the alarms, and a later shadow run
  // would report them as misses of changes it never saw.
  private async clearShadowHits(): Promise<void> {
    try {
      await this.tokenRefreshState.clearShadowHits();
    } catch (error: any) {
      this.logger.error(
        `FastPullTokensService: failed to clear the shadow hits`,
        error?.stack,
      );
    }
  }

  /**
   * `changed` mode: re-read only marked tokens plus one rotation slice, and
   * refresh fiat for all. Marks stay until a clean re-read, so a failed or
   * lost job is retried the next day.
   */
  private async refreshTouchedTokens(): Promise<void> {
    void this.tokenFiatRefreshService
      .refreshAll()
      .catch((error) =>
        this.logger.error(
          `FastPullTokensService: fiat refresh failed`,
          error?.stack,
        ),
      );

    // Tokens still waiting for a clean re-read; a count that keeps growing
    // means some never get one.
    const carried = await this.tokenRefreshState.countMarks().catch(() => null);

    await this.clearShadowHits();
    const scanNote = await this.scanOrMarkAll();

    let rewritten = 0;
    await this.replayCreateHistory(async (transaction) => {
      const stored =
        await this.tokensService.storeCreateTransaction(transaction);
      if (stored?.written) {
        rewritten++;
        // The upsert may have reset the row, so it must be re-read today.
        if (!(await this.markRewritten(stored.token.sale_address))) {
          await this.tokensService.queueTokenInfoPull(
            stored.token.sale_address,
            { lifo: stored.isNewToken },
          );
        }
      }
      return stored?.token ?? null;
    });
    const rotationNote = await this.markRotationSlice();
    const queued = await this.queueMarkedTokens();

    this.logger.warn(
      `${TOKEN_REFRESH_CHANGED_LOG}: daily run: ${scanNote}, replay rewrote ${rewritten} tokens, ` +
        `${rotationNote}, queued ${queued} (${carried ?? 'unknown'} marked before this run)`,
    );
  }

  /**
   * Marks today's slice of all tokens, so every token is re-read at least once
   * per ROTATION_DAYS even when nothing marks it: a change no tx names (an AE
   * inflow to a shared DAO), a mark lost to a crash, or a deploy that changes
   * how token state is computed.
   */
  private async markRotationSlice(): Promise<string> {
    const slices = FastPullTokensService.ROTATION_DAYS;
    const slice = Math.floor(Date.now() / 86_400_000) % slices;
    try {
      const marked = await this.tokenRefreshState.markSlice(slice, slices);
      return `rotation slice ${slice}/${slices} marked ${marked}`;
    } catch (error: any) {
      this.logger.error(
        `FastPullTokensService: failed to mark rotation slice ${slice}/${slices}`,
        error?.stack,
      );
      return 'rotation failed';
    }
  }

  /**
   * Marks the tokens named since the checkpoint, or every token when there is
   * no checkpoint or the scan is incomplete: one full re-read, as `full` mode
   * does daily, instead of a gap that lasts until a scan completes.
   */
  private async scanOrMarkAll(): Promise<string> {
    let scanNote = 'no checkpoint';
    try {
      const checkpoint = await this.tokenRefreshState.scannedHeight();
      if (checkpoint !== null) {
        const scan = await this.scanSince(checkpoint);
        if (scan.complete) {
          return describeScan(scan);
        }
        scanNote = describeScan(scan);
      }
    } catch (error: any) {
      this.logger.error(
        `FastPullTokensService: touched-token scan failed: ${error?.message}`,
        error?.stack,
      );
      scanNote = 'scan failed';
    }
    return `${scanNote}, ${await this.markAllFromTip()}`;
  }

  private async markAllFromTip(): Promise<string> {
    // Read first, so every re-read happens after this height, and the next
    // scan starts below it. A checkpoint above the middleware resets too.
    const tip = await this.tokenTouchScanService
      .middlewareHeight()
      .catch((error) => {
        this.logger.error(
          `FastPullTokensService: no middleware height, so the scan checkpoint stays where it is`,
          error?.stack,
        );
        return null;
      });
    let marked: number;
    try {
      marked = await this.tokenRefreshState.markAll();
    } catch (error: any) {
      // Marks from earlier runs still queue.
      this.logger.error(
        `FastPullTokensService: failed to mark every token`,
        error?.stack,
      );
      return 'marking all failed';
    }
    if (tip !== null) {
      try {
        await this.tokenRefreshState.setScannedHeight(tip);
      } catch (error: any) {
        this.logger.error(
          `FastPullTokensService: failed to store the scan checkpoint ${tip}`,
          error?.stack,
        );
      }
    }
    return `marked all ${marked}`;
  }

  /**
   * Scans from the checkpoint to the middleware tip. The overlap re-reads
   * generations the middleware may have changed since, as block validation
   * does.
   */
  private async scanSince(checkpoint: number): Promise<ScanSummary> {
    const tip = await this.tokenTouchScanService.middlewareHeight();
    const from = Math.max(0, checkpoint - TOTAL_BLOCKS_TO_HAVE_STABLE_DATA);
    const window = `gen:${from}-${tip}`;
    if (tip < checkpoint) {
      this.logger.error(
        `FastPullTokensService: middleware height ${tip} is below the scan checkpoint ${checkpoint}`,
      );
      return { window, complete: false, pages: 0, addresses: 0, marked: 0 };
    }
    const result = await this.tokenTouchScanService.scan(from, tip);
    if (result.complete) {
      await this.tokenRefreshState.setScannedHeight(tip);
    }
    return { window, ...result };
  }

  // New and changed rows are re-read in `changed` mode, so `shadow` mode
  // must not report them. A failed mark must not stop the replay.
  private async markRewritten(saleAddress: string): Promise<boolean> {
    try {
      await this.tokenRefreshState.mark([saleAddress]);
      return true;
    } catch (error: any) {
      this.logger.error(
        `FastPullTokensService: failed to mark ${saleAddress}`,
        error?.stack,
      );
      return false;
    }
  }

  private async queueMarkedTokens(): Promise<number> {
    const saleAddresses = await this.tokenRefreshState.markedSaleAddresses();
    for (
      let start = 0;
      start < saleAddresses.length;
      start += FastPullTokensService.QUEUE_BATCH_SIZE
    ) {
      await this.pullTokenInfoQueue.addBulk(
        saleAddresses
          .slice(start, start + FastPullTokensService.QUEUE_BATCH_SIZE)
          .map((saleAddress) => ({
            data: {
              saleAddress: saleAddress as IPullTokenInfoQueue['saleAddress'],
            },
            opts: {
              jobId: `pullTokenInfo-${saleAddress}`,
              removeOnComplete: true,
              // See TokensService.queueTokenInfoPull.
              removeOnFail: true,
            },
          })),
      );
    }
    return saleAddresses.length;
  }

  // Drops live jobs too, so only a run that re-queues every token may do it,
  // which `changed` mode does not.
  private async emptyTokenQueues(): Promise<void> {
    await Promise.all(
      [this.pullTokenHoldersQueue, this.pullTokenInfoQueue].map(
        async (queue) => {
          // empty() drops the delayed set but keeps those jobs' data, so
          // their job ids stay taken and later adds with them do nothing.
          await queue.clean(0, 'delayed');
          // Failed jobs hold their ids the same way, and empty() leaves them.
          // Best effort, so a failed cleanup never stops the refresh.
          try {
            await queue.clean(0, 'failed');
          } catch (error: any) {
            this.logger.warn(
              `FastPullTokensService: failed to clean the failed jobs of ${queue.name}: ${error?.message}`,
            );
          }
          await queue.empty();
        },
      ),
    );
  }

  private async replayCreateHistory(handle: CreateTxHandler): Promise<void> {
    const factory = await this.communityFactoryService.getCurrentFactory();

    const queryString = new URLSearchParams({
      direction: 'backward',
      limit: '100',
      type: 'contract_call',
      contract: factory.address,
    }).toString();
    const url = `${ACTIVE_NETWORK.middlewareUrl}/v3/transactions?${queryString}`;

    await this.loadCreatedCommunityFromMdw(url, handle);
  }

  private async loadCreatedCommunityFromMdw(
    url: string,
    handle: CreateTxHandler = (transaction) =>
      this.tokensService.createTokenFromRawTransaction(transaction),
  ): Promise<void> {
    let nextUrl: string | null = url;

    while (nextUrl) {
      this.logger.log('loadCreatedCommunityFromMdw->url::', nextUrl);

      let result: any;
      let retries = 0;
      while (true) {
        try {
          result = await fetchJson(nextUrl);
          break;
        } catch (error) {
          if (retries < MAX_RETRIES_WHEN_REQUEST_FAILED) {
            retries++;
            await new Promise((resolve) =>
              setTimeout(resolve, WAIT_TIME_WHEN_REQUEST_FAILED),
            );
          } else {
            this.logger.error('loadCreatedCommunityFromMdw->error::', error);
            return;
          }
        }
      }

      if (result?.data?.length) {
        for (const transaction of result.data) {
          try {
            const token = await handle(transaction);
            if (!token) {
              continue;
            }
            await this.transactionService.saveTransaction(
              camelcaseKeysDeep(transaction),
              token,
            );
          } catch (error: any) {
            this.logger.error(
              `loadCreatedCommunityFromMdw->error:: for tx: ${transaction?.tx?.hash}`,
              error?.message,
              error?.stack,
            );
          }
        }
      } else {
        this.logger.log('loadCreatedCommunityFromMdw->no data::', nextUrl);
      }

      nextUrl = resolveMiddlewareNextUrlSafely(
        result.next,
        ACTIVE_NETWORK.middlewareUrl,
        this.logger,
        'FastPullTokensService.loadCreatedCommunityFromMdw',
      );
    }
  }
}
