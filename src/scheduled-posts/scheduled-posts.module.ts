import { Module } from '@nestjs/common';
import { ProfileMediaCoreModule } from '../profile-media/profile-media-core.module';
import { ProfileSpendQueueModule } from '../profile/profile-spend-queue.module';
import { ScheduledPostsChain } from './scheduled-posts-chain.service';
import { ScheduledPostsWorker } from './scheduled-posts-worker.service';
import {
  SCHEDULED_POSTS_CONFIG,
  scheduledPostsConfig,
} from './scheduled-posts.config';
import {
  ScheduledPostsController,
  ScheduledPostsGate,
} from './scheduled-posts.controller';
import { ScheduledPostsService } from './scheduled-posts.service';

@Module({
  imports: [ProfileMediaCoreModule, ProfileSpendQueueModule],
  providers: [
    {
      provide: SCHEDULED_POSTS_CONFIG,
      useFactory: () => scheduledPostsConfig(),
    },
    ScheduledPostsChain,
    ScheduledPostsService,
    ScheduledPostsWorker,
    ScheduledPostsGate,
  ],
  controllers: [ScheduledPostsController],
})
export class ScheduledPostsModule {}
