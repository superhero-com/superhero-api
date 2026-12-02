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
import { SYNC_TOKEN_HOLDERS_QUEUE } from './constants';

export interface ISyncTokenHoldersQueue {
  saleAddress: Encoded.ContractAddress;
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
      await this.withJobTimeout(syncPromise, 'timeout');
      const durationMs = Date.now() - startedAt;
      recordSyncTokenHoldersDuration(durationMs);
      this.logger.debug(
        `SyncTokenHoldersQueue->completed:${saleAddress} (${durationMs}ms)`,
      );
    } catch (error: any) {
      if (error instanceof RetryableTokenHoldersSyncError) {
        this.logger.warn(
          `SyncTokenHoldersQueue->retry-scheduled:${saleAddress} in ${error.retryDelayMs}ms`,
        );
        await job.queue.add(
          {
            saleAddress,
          },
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

  private async withJobTimeout(
    promise: Promise<unknown>,
    label: string,
  ): Promise<void> {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<void>((_, reject) => {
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
