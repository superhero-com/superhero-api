import { MAX_TOKENS_TO_CHECK_WITHOUT_HOLDERS } from '@/configs/constants';
import { Token } from '@/tokens/entities/token.entity';
import { SYNC_TOKEN_HOLDERS_QUEUE } from '@/tokens/queues/constants';
import { InjectQueue } from '@nestjs/bull';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bull';
import { Repository } from 'typeorm';

@Injectable()
export class FixHoldersService {
  private readonly logger = new Logger(FixHoldersService.name);

  constructor(
    @InjectRepository(Token)
    private tokensRepository: Repository<Token>,

    @InjectQueue(SYNC_TOKEN_HOLDERS_QUEUE)
    private readonly syncTokenHoldersQueue: Queue,
  ) {
    //
  }

  onModuleInit() {
    this.fixBrokenHolders();
  }

  async syncTokenHolders(token: Token) {
    await this.syncTokenHoldersQueue.add(
      {
        saleAddress: token.sale_address,
      },
      {
        jobId: `syncTokenHolders-${token.sale_address}`,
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
  }

  fixingTokensHolders = false;
  // auto fix job, that will search for all tokens that have 0 holders and double-check them
  @Cron(CronExpression.EVERY_5_MINUTES)
  async fixBrokenHolders() {
    if (this.fixingTokensHolders) {
      return;
    }
    this.fixingTokensHolders = true;
    this.logger.log('Fixing broken holders...');

    try {
      await this.checkTokensWithoutHolders();
      this.logger.log('Fixing broken holders... done');
    } catch (error: any) {
      this.logger.error(
        `FixHoldersService.fixBrokenHolders: ${error.message}`,
        error.stack,
      );
    } finally {
      this.fixingTokensHolders = false;
    }
  }

  async checkTokensWithoutHolders() {
    const tokens = await this.tokensRepository
      .createQueryBuilder('token')
      .where('token.holders_count = :holdersCount', { holdersCount: 0 })
      // Zero supply really has no holders; without this the same zero-supply
      // tokens filled the batch and re-synced every run.
      .andWhere('token.total_supply > 0')
      .orderBy('token.total_supply', 'DESC')
      .take(MAX_TOKENS_TO_CHECK_WITHOUT_HOLDERS)
      .getMany();
    for (const token of tokens) {
      await this.syncTokenHolders(token);
    }
  }
}
