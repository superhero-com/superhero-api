import { TokensService } from '@/tokens/tokens.service';
import { Encoded } from '@aeternity/aepp-sdk';
import { InjectQueue, Process, Processor } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import { Job, Queue } from 'bull';
import { PULL_TOKEN_INFO_QUEUE, SYNC_TOKEN_HOLDERS_QUEUE } from './constants';

export interface IPullTokenInfoQueue {
  saleAddress: Encoded.ContractAddress;
  shouldBroadcast?: boolean;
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
      const storedSupply = token?.total_supply;
      const live = await this.tokenService.syncTokenPrice(token);
      this.logger.debug(
        `PullTokenInfoQueue->completed:${job.data.saleAddress}`,
      );
      // Zero supply means every balance is zero. The stored supply must agree
      // because a failed total_supply() read also comes back as 0.
      if (
        token &&
        !token.holders_count &&
        isZeroAmount(storedSupply) &&
        isZeroAmount(live?.total_supply)
      ) {
        return;
      }
      void this.syncTokenHoldersQueue.add(
        {
          saleAddress: job.data.saleAddress,
        },
        {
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
        },
      );
    } catch (error) {
      this.logger.error(`PullTokenInfoQueue->error`, error);
    }
  }
}
