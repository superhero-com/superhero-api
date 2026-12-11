import { AePricingModule } from '@/ae-pricing/ae-pricing.module';
import { AeModule } from '@/ae/ae.module';
import { BullModule } from '@nestjs/bull';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AccountTokensController } from './account-tokens.controller';
import { AnalyticTokensController } from './analytics-tokens.controller';
import { TokenHolder } from './entities/token-holders.entity';
import { Token } from './entities/token.entity';
import {
  DELETE_OLD_TOKENS_QUEUE,
  PULL_TOKEN_INFO_QUEUE,
  SYNC_TOKEN_HOLDERS_QUEUE,
  UPDATE_TRENDING_SCORES_QUEUE,
} from './queues/constants';
import { PullTokenInfoQueue } from './queues/pull-token-info.queue';
import { RemoveOldTokensQueue } from './queues/remove-old-tokens.queue';
import { SyncTokenHoldersQueue } from './queues/sync-token-holders.queue';
import { UpdateTrendingScoresQueue } from './queues/update-trending-scores.queue';
import { TokenWebsocketGateway } from './token-websocket.gateway';
import { TokensController } from './tokens.controller';
import { TokensService } from './tokens.service';
import { Transaction } from '@/transactions/entities/transaction.entity';
import { UpdateTrendingTokensService } from './services/update-trending-tokens.service';
import { TokenPerformanceController } from './controllers/token-performance.controller';
import { TokenEligibilityCounts } from './entities/token-eligibility-counts.entity';
import { TokenTradeEligibilityCounts } from './entities/token-trade-eligibility-counts.entity';
import { TokenPerformance } from './entities/token-performance.entity';
import { TokenRank } from './entities/token-rank.entity';
import { TokenRefreshMark } from './entities/token-refresh-mark.entity';
import { TokenRefreshScan } from './entities/token-refresh-scan.entity';
import { TokenRefreshShadowHit } from './entities/token-refresh-shadow-hit.entity';
import { RefreshTokenEligibilityCountsService } from './services/refresh-token-eligibility-counts.service';
import { RefreshTokenPerformanceService } from './services/refresh-token-performance.service';
import { RefreshTokenRanksService } from './services/refresh-token-ranks.service';
import { TokenHoldersLockService } from './services/token-holders-lock.service';
import { TokenFiatRefreshService } from './services/token-fiat-refresh.service';
import { TokenRefreshStateService } from './services/token-refresh-state.service';
import { Post } from '@/social/entities/post.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Token,
      TokenHolder,
      TokenEligibilityCounts,
      TokenTradeEligibilityCounts,
      TokenPerformance,
      TokenRank,
      TokenRefreshMark,
      TokenRefreshScan,
      TokenRefreshShadowHit,
      Transaction,
      Post,
    ]),
    AeModule,
    AePricingModule,
    BullModule.registerQueue(
      {
        name: PULL_TOKEN_INFO_QUEUE,
      },
      {
        name: SYNC_TOKEN_HOLDERS_QUEUE,
      },
      {
        name: DELETE_OLD_TOKENS_QUEUE,
      },
      {
        name: UPDATE_TRENDING_SCORES_QUEUE,
      },
    ),
  ],
  controllers: [
    TokensController,
    AccountTokensController,
    AnalyticTokensController,
    TokenPerformanceController,
  ],
  providers: [
    TokensService,
    TokenWebsocketGateway,
    PullTokenInfoQueue,
    SyncTokenHoldersQueue,
    UpdateTrendingScoresQueue,
    RemoveOldTokensQueue,
    TokenHoldersLockService,
    UpdateTrendingTokensService,
    RefreshTokenEligibilityCountsService,
    RefreshTokenPerformanceService,
    RefreshTokenRanksService,
    TokenRefreshStateService,
    TokenFiatRefreshService,
  ],
  exports: [
    TypeOrmModule,
    TokensService,
    TokenWebsocketGateway,
    TokenRefreshStateService,
    TokenFiatRefreshService,
  ],
})
export class TokensModule {
  onModuleInit() {
    //
  }
}
