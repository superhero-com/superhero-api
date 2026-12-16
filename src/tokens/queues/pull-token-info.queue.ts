import { TokensService } from '@/tokens/tokens.service';
import { Encoded } from '@aeternity/aepp-sdk';
import { InjectQueue, Process, Processor } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import { Job, Queue } from 'bull';
import { TokenRefreshStateService } from '../services/token-refresh-state.service';
import {
  chainStateChanges,
  reportShadowHit,
} from '../utils/token-refresh-compare.util';
import { PULL_TOKEN_INFO_QUEUE, SYNC_TOKEN_HOLDERS_QUEUE } from './constants';
import type { ISyncTokenHoldersQueue } from './sync-token-holders.queue';

export interface IPullTokenInfoQueue {
  saleAddress: Encoded.ContractAddress;
  shouldBroadcast?: boolean;
  // Set by the shadow-mode sweep: report changes on tokens nothing marked.
  shadowCompare?: boolean;
}

const isZeroAmount = (value: BigNumber | null | undefined): boolean =>
  value != null && new BigNumber(value).isZero();

@Processor(PULL_TOKEN_INFO_QUEUE)
export class PullTokenInfoQueue {
  private readonly logger = new Logger(PullTokenInfoQueue.name);

  constructor(
    @InjectQueue(SYNC_TOKEN_HOLDERS_QUEUE)
    private readonly syncTokenHoldersQueue: Queue,

    private tokenService: TokensService,

    private readonly tokenRefreshState: TokenRefreshStateService,
  ) {
    //
  }

  @Process({
    concurrency: 5,
  })
  async process(job: Job<IPullTokenInfoQueue>) {
    this.logger.log(`PullTokenInfoQueue->started:${job.data.saleAddress}`);
    try {
      const token = await this.tokenService.getToken(
        job.data.saleAddress,
        true,
      );
      // Read before the refresh, so a mark made during it outlives it.
      const markVersion = token
        ? await this.readMarkVersion(token.sale_address)
        : null;
      const storedSupply = token?.total_supply;
      const live = await this.tokenService.syncTokenPrice(token);
      this.logger.debug(
        `PullTokenInfoQueue->completed:${job.data.saleAddress}`,
      );
      const cleanRead = !!live && live.failedReads.length === 0;
      // A failed read marks the token, so only clean reads are compared.
      const shadowCompare =
        !!job.data.shadowCompare && cleanRead && markVersion === null;
      if (shadowCompare) {
        const changes = chainStateChanges(token, live.data);
        if (changes.length) {
          // Never throws, so the catch-all below can't skip the holders sync.
          await reportShadowHit(
            this.tokenRefreshState,
            this.logger,
            token.sale_address,
            changes,
          );
        }
      }
      const clearMarkVersion = cleanRead ? markVersion : null;
      // Zero supply means every balance is zero. The stored supply must agree
      // because a failed total_supply() read also comes back as 0. Stored
      // holders still need the sync to prune them, even with holders_count at 0.
      if (
        token &&
        !token.holders_count &&
        isZeroAmount(storedSupply) &&
        isZeroAmount(live?.data.total_supply) &&
        !(await this.tokenService.hasStoredHolders(token))
      ) {
        if (clearMarkVersion) {
          await this.tokenRefreshState.clearMark(
            token.sale_address,
            clearMarkVersion,
          );
        }
        return;
      }
      const holdersJob: ISyncTokenHoldersQueue = {
        saleAddress: job.data.saleAddress,
        ...(clearMarkVersion && { clearMarkVersion }),
        ...(shadowCompare && { shadowCompare }),
      };
      void this.syncTokenHoldersQueue.add(holdersJob, {
        jobId: `syncTokenHolders-${job.data.saleAddress}`,
        removeOnComplete: true,
        removeOnFail: true,
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 3_000,
        },
        timeout: Number(
          process.env.SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS || 180_000,
        ),
      });
    } catch (error) {
      this.logger.error(`PullTokenInfoQueue->error`, error);
    }
  }

  /**
   * `undefined` when the mark can't be read: then nothing is cleared or
   * compared, and the refresh itself still runs.
   */
  private async readMarkVersion(
    saleAddress: string,
  ): Promise<string | null | undefined> {
    try {
      return await this.tokenRefreshState.markVersion(saleAddress);
    } catch (error: any) {
      this.logger.error(
        `PullTokenInfoQueue->mark-version-error:${saleAddress}`,
        error?.stack,
      );
      return undefined;
    }
  }
}
