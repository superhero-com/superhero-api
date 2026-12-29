import { ShortsFeatureModule } from './shorts/shorts-feature.module';
import { ScheduleModule } from '@nestjs/schedule';
import { BullBoardModule } from './bull-board/bull-board.module';

import { BullModule } from '@nestjs/bull';
import { CacheModule } from '@nestjs/cache-manager';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { GraphQLModule } from '@nestjs/graphql';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { join } from 'path';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Keyv } from 'keyv';
import { LRUCache } from 'lru-cache';
import { AePricingModule } from './ae-pricing/ae-pricing.module';
import { AeModule } from './ae/ae.module';
import { QUERY_LIMIT_OPTIONS } from './api-core/graphql/query-limits';
import { GRAPHQL_PATH } from './api-core/graphql/rate-limit';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { BclModule } from './bcl/bcl.module';
import { APP_DATABASE_CONFIG, REDIS_CONFIG } from './configs';
import {
  DELETE_OLD_TOKENS_QUEUE,
  PULL_TOKEN_INFO_QUEUE,
  SYNC_TOKEN_HOLDERS_QUEUE,
} from './tokens/queues/constants';
import { TokensModule } from './tokens/tokens.module';
import { TransactionsModule } from './transactions/transactions.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { JourneyModule } from './journey/journey.module';
import { AffiliationModule } from './affiliation/affiliation.module';
import { AccountModule } from './account/account.module';
import { TrendingTagsModule } from './trending-tags/trending-tags.module';
import { PostModule } from './social/post.module';
import { DexModule } from './dex/dex.module';
import { TipModule } from './tipping/tip.module';
import { MdwModule } from './mdw-sync/mdw.module';
import { SyncState } from './mdw-sync/entities/sync-state.entity';
import { ProfileModule } from './profile/profile.module';
import { StabilizationModule } from './stabilization/stabilization.module';
import { AddressLinksModule } from './plugins/address-links/address-links.module';
import { SocialGraphModule } from './plugins/social-graph/social-graph.module';
import { NotificationsModule } from './notifications/notifications.module';
import { AnnouncementsModule } from './announcements/announcements.module';
import { TokenGatedRoomsModule } from './token-gated-rooms/token-gated-rooms.module';
import { SearchModule } from './search/search.module';
import { FeedModule } from './feed/feed.module';
import { ArticlesModule } from './articles/articles.module';
import { ScheduledPostsModule } from './scheduled-posts/scheduled-posts.module';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    ConfigModule.forRoot(),
    ShortsFeatureModule.register(),
    CacheModule.registerAsync({
      isGlobal: true,
      useFactory: () => ({
        stores: [
          new Keyv({
            // Shared by every CacheInterceptor URL variant (search/order/page
            // permutations) plus manual cache keys (trending, profile, etc.).
            // 2000 evicted too fast to keep the hottest list-endpoint entries
            // warm; raised to 10000 to improve hit rate. Entries are mostly
            // small token/price JSON objects, so this stays well within
            // typical container memory limits.
            store: new LRUCache<string, any>({ max: 10000 }),
          }),
        ],
      }),
    }),
    BullModule.forRoot({
      redis: REDIS_CONFIG,
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: 100,
      },
    }),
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
    ),
    TypeOrmModule.forRoot({
      ...APP_DATABASE_CONFIG,
      entities: [__dirname + '/**/entities/*.entity{.ts,.js}'],
    }),
    TypeOrmModule.forFeature([SyncState]),
    GraphQLModule.forRoot<ApolloDriverConfig>({
      driver: ApolloDriver,
      path: GRAPHQL_PATH,
      // Production containers can use a read-only application filesystem.
      autoSchemaFile:
        process.env.NODE_ENV === 'production'
          ? true
          : join(process.cwd(), 'src/schema.gql'),
      sortSchema: true,
      playground: false,
      // Keep introspection + GraphiQL off in production so the full schema
      // is not a reconnaissance aid for unauthenticated callers.
      graphiql: process.env.NODE_ENV !== 'production',
      introspection: process.env.NODE_ENV !== 'production',
      hideSchemaDetailsFromClientErrors: true,
      ...QUERY_LIMIT_OPTIONS,
    }),
    MdwModule,
    AeModule,
    TokensModule,
    TransactionsModule,
    AePricingModule,
    BclModule,
    // Before AnalyticsModule: keeps /analytics/journey/* ahead of any
    // /analytics/:something route in Express's registration order.
    JourneyModule,
    AnalyticsModule,
    BullBoardModule.forRoot(),
    AffiliationModule,
    AccountModule,
    TrendingTagsModule,
    PostModule,
    DexModule,
    TipModule,
    ProfileModule,
    StabilizationModule,
    AddressLinksModule,
    SocialGraphModule,
    NotificationsModule,
    AnnouncementsModule,
    // Token-gated rooms (NIP-29). Single always-on process — indexing listeners,
    // HTTP read API, and the relay duties (writer/subscriber + Bull consumers)
    // all load here; the relay duties self-enable iff a relay is configured
    // (`TG_RELAY_URL` + `TG_BOT_NSEC`). See deworker-plan.md.
    TokenGatedRoomsModule,
    SearchModule,
    FeedModule,
    ArticlesModule,
    ScheduledPostsModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
