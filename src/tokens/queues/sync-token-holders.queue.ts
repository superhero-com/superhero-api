import { recordSyncTokenHoldersDuration } from '@/utils/stabilization-metrics';
import { Encoded } from '@aeternity/aepp-sdk';
import { Process, Processor } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import { Job } from 'bull';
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
}

@Processor(SYNC_TOKEN_HOLDERS_QUEUE)
export class SyncTokenHoldersQueue {
  private readonly logger = new Logger(SyncTokenHoldersQueue.name);
  private readonly jobTimeoutMs = Number(
    process.env.SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS || 180_000,
  );
  private readonly inFlightSyncs = new Map<string, Promise<unknown>>();
  private readonly inFlightStartedAt = new Map<string, number>();

  constructor(
    private tokenService: TokensService,
    private readonly tokenHoldersLockService: TokenHoldersLockService,
    private readonly tokenRefreshState: TokenRefreshStateService,
  ) {
    //
  }

  /**
   * @param job
   */
  @Process({
    concurrency: 10,
  })
  async process(job: Job<ISyncTokenHoldersQueue>) {
    const saleAddress = job.data.saleAddress;
    this.logger.log(`SyncTokenHoldersQueue->started:${saleAddress}`);

    const runningSync = this.inFlightSyncs.get(saleAddress);
    const runningFor =
      Date.now() - (this.inFlightStartedAt.get(saleAddress) ?? Date.now());
    // Past the lock TTL the sync is presumed hung, and its Redis lock is gone.
    if (runningSync && runningFor < this.tokenHoldersLockService.lockTtlMs) {
      this.logger.warn(
        `SyncTokenHoldersQueue->join-inflight:${saleAddress} (${runningFor}ms running)`,
      );
      await this.withJobTimeout(runningSync, 'join-inflight timeout');
      return;
    }

    const lockOwnerToken =
      await this.tokenHoldersLockService.acquireLock(saleAddress);
    if (!lockOwnerToken) {
      this.logger.warn(`SyncTokenHoldersQueue->skip-locked:${saleAddress}`);
      return;
    }

    const storedHolders = job.data.shadowCompare
      ? await this.readHoldersSnapshot(saleAddress)
      : null;

    const startedAt = Date.now();
    // Released when the sync settles, not when this job times out, so the
    // job's retry joins the running sync instead of starting a second one.
    const syncPromise = this.tokenService
      .loadAndSaveTokenHoldersFromMdw(saleAddress)
      .finally(async () => {
        if (this.inFlightSyncs.get(saleAddress) === syncPromise) {
          this.inFlightSyncs.delete(saleAddress);
          this.inFlightStartedAt.delete(saleAddress);
        }
        const released = await this.tokenHoldersLockService.releaseLock(
          saleAddress,
          lockOwnerToken,
        );
        if (!released) {
          this.logger.warn(
            `SyncTokenHoldersQueue->lock-release-missed:${saleAddress}`,
          );
        }
      });

    this.inFlightSyncs.set(saleAddress, syncPromise);
    this.inFlightStartedAt.set(saleAddress, startedAt);

    try {
      const stored = await this.withJobTimeout(syncPromise, 'timeout');
      const durationMs = Date.now() - startedAt;
      recordSyncTokenHoldersDuration(durationMs);
      this.logger.debug(
        `SyncTokenHoldersQueue->completed:${saleAddress} (${durationMs}ms)`,
      );
      // null means the sync skipped its write.
      if (stored) {
        await this.afterHoldersStored(job.data, storedHolders);
      }
    } catch (error: any) {
      if (error instanceof RetryableTokenHoldersSyncError) {
        this.logger.warn(
          `SyncTokenHoldersQueue->retry-scheduled:${saleAddress} in ${error.retryDelayMs}ms`,
        );
        await job.queue.add(
          { ...job.data },
          {
            jobId: `syncTokenHolders-retry-${saleAddress}`,
            delay: error.retryDelayMs,
            removeOnComplete: true,
            removeOnFail: true,
            attempts: 1,
            timeout: this.jobTimeoutMs,
          },
        );
        return;
      }
      this.logger.error(
        `SyncTokenHoldersQueue->error:${saleAddress} (${Date.now() - startedAt}ms)`,
        error,
        error.stack,
      );
      throw error;
    }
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
  ): Promise<T> {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(
            () =>
              reject(
                new Error(
                  `SyncTokenHoldersQueue ${label} after ${this.jobTimeoutMs}ms`,
                ),
              ),
            this.jobTimeoutMs,
          );
        }),
      ]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }
}
