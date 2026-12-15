import { Module } from '@nestjs/common';
import { ProfileSpendQueueService } from './services/profile-spend-queue.service';

/** One wallet queue shared by name claims, profile rewards and Shorts Likes. */
@Module({
  providers: [ProfileSpendQueueService],
  exports: [ProfileSpendQueueService],
})
export class ProfileSpendQueueModule {}
