import { recordSyncTokenHoldersDuration } from '@/utils/stabilization-metrics';
import { Encoded } from '@aeternity/aepp-sdk';
import { Process, Processor } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import { Job, JobId } from 'bull';
import {
  RetryableTokenHoldersSyncError,
  TokensService,
} from '../tokens.service';
import { TokenHoldersLockService } from '../services/token-holders-lock.service';
import {
  HoldersSnapshot,
  TokenRefreshStateService,
} from '../services/token-refresh-state.service';
import {
  holdersChanges,
  reportShadowHit,
} from '../utils/token-refresh-compare.util';
import { SYNC_TOKEN_HOLDERS_QUEUE } from './constants';

export interface ISyncTokenHoldersQueue {
  saleAddress: Encoded.ContractAddress;
  // From a clean token info pull: the mark this sync completes.
  clearMarkVersion?: string;
  // Set by the shadow-mode sweep for a token nothing marked.
  shadowCompare?: boolean;
  // Retries already spent on writes skipped because a trade raced the read.
  tradeRetries?: number;
}

interface HolderSync {
  jobId: JobId;
  startedAt: number;
  promise: Promise<void>;
}

@Processor(SYNC_TOKEN_HOLDERS_QUEUE)
export class SyncTokenHoldersQueue {
  private readonly logger = new Logger(SyncTokenHoldersQueue.name);
  private readonly jobTimeoutMs = Number(
    process.env.SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS || 180_000,
  );
  // Each retry is another chain read, and a busy token can race every one.
  private readonly tradeRetryLimit = 3;
  private readonly tradeRetryDelayMs = 30_000;
  private readonly inFlightSyncs = new Map<string, HolderSync>();

  constructor(
    private tokenService: TokensService,
    private readonly tokenHoldersLockService: TokenHoldersLockService,
    private readonly tokenRefreshState: TokenRefreshStateService,
  ) {}

  @Process({
    concurrency: 10,
  })
  async process(job: Job<ISyncTokenHoldersQueue>) {
    const saleAddress = job.data.saleAddress;
    this.logger.log(`SyncTokenHoldersQueue->started:${saleAddress}`);

    const runningSync = this.inFlightSyncs.get(saleAddress);
    const startedAt = Date.now();
    const runningFor = startedAt - (runningSync?.startedAt ?? startedAt);
    if (runningSync && runningFor < this.tokenHoldersLockService.lockTtlMs) {
      // A different job may try to enqueue this very recovery ID.
      if (this.isRecoveryJob(job) && runningSync.jobId !== job.id) {
        await this.withJobTimeout(this.onLockContention(job), 'timeout');
        return;
      }
      this.logger.warn(
        `SyncTokenHoldersQueue->join-inflight:${saleAddress} (${runningFor}ms running)`,
      );
      await this.withJobTimeout(runningSync.promise, 'join-inflight timeout');
      return;
    }

    // Bull can time out its waiter while the operation still owns the lock.
    const promise = this.syncHolders(job, startedAt)
      .catch((error: unknown) => {
        this.logger.error(`SyncTokenHoldersQueue->error:${saleAddress}`, error);
        throw error;
      })
      .finally(() => {
        if (this.inFlightSyncs.get(saleAddress)?.promise === promise) {
          this.inFlightSyncs.delete(saleAddress);
        }
      });
    this.inFlightSyncs.set(saleAddress, { jobId: job.id, startedAt, promise });
    // A restart would lose the recovery still running past the timeout.
    await this.withJobTimeout(promise, 'timeout', () =>
      this.isRecoveryJob(job) ? this.markForFinalAttempt(job) : undefined,
    );
  }

  private async syncHolders(
    job: Job<ISyncTokenHoldersQueue>,
    startedAt: number,
  ) {
    const { saleAddress } = job.data;
    const lockOwnerToken = await this.tokenHoldersLockService
      .acquireLock(saleAddress)
      .catch(async (error: unknown) => {
        await this.tokenRefreshState.mark([saleAddress]);
        throw error;
      });
    if (!lockOwnerToken) {
      await this.onLockContention(job);
      return;
    }

    try {
      const storedHolders = job.data.shadowCompare
        ? await this.readHoldersSnapshot(saleAddress)
        : null;
      let stored: Awaited<
        ReturnType<TokensService['loadAndSaveTokenHoldersFromMdw']>
      >;
      try {
        stored =
          await this.tokenService.loadAndSaveTokenHoldersFromMdw(saleAddress);
      } catch (error) {
        const jobId = this.contractRetryJobId(saleAddress);
        if (
          error instanceof RetryableTokenHoldersSyncError &&
          job.id !== jobId
        ) {
          await this.enqueueRetry(job, job.data, jobId, error.retryDelayMs);
          return;
        }
        if (this.isRecoveryJob(job)) {
          await this.markForFinalAttempt(job);
        }
        throw error;
      }

      const durationMs = Date.now() - startedAt;
      recordSyncTokenHoldersDuration(durationMs);
      this.logger.debug(
        `SyncTokenHoldersQueue->completed:${saleAddress} (${durationMs}ms)`,
      );
      if (stored === 'retry') {
        await this.retryAfterTrade(job);
      } else if (stored) {
        await this.afterHoldersStored(job.data, storedHolders);
      } else if (this.isRecoveryJob(job)) {
        await this.tokenRefreshState.mark([saleAddress]);
      }
    } finally {
      const released = await this.tokenHoldersLockService.releaseLock(
        saleAddress,
        lockOwnerToken,
      );
      if (!released) {
        this.logger.warn(
          `SyncTokenHoldersQueue->lock-release-missed:${saleAddress}`,
        );
      }
    }
  }

  private async onLockContention(job: Job<ISyncTokenHoldersQueue>) {
    const { saleAddress } = job.data;
    this.logger.warn(`SyncTokenHoldersQueue->skip-locked:${saleAddress}`);
    if (this.isRecoveryJob(job) || job.attemptsMade > 0) {
      await this.markForFinalAttempt(job);
      throw new Error(`Holder sync lock is busy for ${saleAddress}`);
    }
  }

  private isRecoveryJob(job: Job<ISyncTokenHoldersQueue>) {
    return (
      !!job.data.tradeRetries ||
      job.id === this.contractRetryJobId(job.data.saleAddress)
    );
  }

  private contractRetryJobId(saleAddress: string) {
    return `syncTokenHolders-retry-${saleAddress}`;
  }

  private async markForFinalAttempt(job: Job<ISyncTokenHoldersQueue>) {
    if ((job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1)) {
      await this.tokenRefreshState.mark([job.data.saleAddress]);
    }
  }

  private async retryAfterTrade(job: Job<ISyncTokenHoldersQueue>) {
    const { saleAddress } = job.data;
    const attempt = (job.data.tradeRetries ?? 0) + 1;
    if (attempt > this.tradeRetryLimit) {
      this.logger.warn(
        `SyncTokenHoldersQueue->trade-retries-exhausted:${saleAddress}`,
      );
      await this.tokenRefreshState.mark([saleAddress]);
      return;
    }
    await this.enqueueRetry(
      job,
      { ...job.data, tradeRetries: attempt },
      `syncTokenHolders-trade-retry-${saleAddress}-${attempt}`,
      this.tradeRetryDelayMs,
    );
  }

  private async enqueueRetry(
    job: Job<ISyncTokenHoldersQueue>,
    data: ISyncTokenHoldersQueue,
    jobId: string,
    delay: number,
  ) {
    try {
      await job.queue.add(data, {
        jobId,
        delay,
        removeOnComplete: true,
        removeOnFail: true,
        attempts: 3,
        backoff: {
          type: 'fixed',
          delay: this.tokenHoldersLockService.lockTtlMs,
        },
        timeout: this.jobTimeoutMs,
      });
    } catch (error) {
      await this.tokenRefreshState.mark([data.saleAddress]);
      throw error;
    }
    this.logger.warn(
      `SyncTokenHoldersQueue->retry-scheduled:${data.saleAddress} in ${delay}ms`,
    );
  }

  private async afterHoldersStored(
    data: ISyncTokenHoldersQueue,
    storedHolders: HoldersSnapshot | null,
  ): Promise<void> {
    try {
      if (data.clearMarkVersion) {
        await this.tokenRefreshState.clearMark(
          data.saleAddress,
          data.clearMarkVersion,
        );
      }
      if (storedHolders) {
        const synced = await this.tokenRefreshState.holdersSnapshot(
          data.saleAddress,
        );
        const changes = synced ? holdersChanges(storedHolders, synced) : [];
        if (changes.length) {
          await reportShadowHit(
            this.tokenRefreshState,
            this.logger,
            data.saleAddress,
            changes,
          );
        }
      }
    } catch (error: any) {
      // The holders are stored; a retry would only sync them again.
      this.logger.error(
        `SyncTokenHoldersQueue->after-store-error:${data.saleAddress}`,
        error?.stack,
      );
    }
  }

  private async readHoldersSnapshot(
    saleAddress: string,
  ): Promise<HoldersSnapshot | null> {
    try {
      return await this.tokenRefreshState.holdersSnapshot(saleAddress);
    } catch (error: any) {
      this.logger.error(
        `SyncTokenHoldersQueue->holders-snapshot-error:${saleAddress}`,
        error?.stack,
      );
      return null;
    }
  }

  private async withJobTimeout<T>(
    promise: Promise<T>,
    label: string,
    onTimeout?: () => Promise<void> | undefined,
  ): Promise<T> {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            const error = new Error(
              `SyncTokenHoldersQueue ${label} after ${this.jobTimeoutMs}ms`,
            );
            Promise.resolve(onTimeout?.()).then(() => reject(error), reject);
          }, this.jobTimeoutMs);
        }),
      ]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }
}
