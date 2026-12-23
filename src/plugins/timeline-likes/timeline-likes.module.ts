import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AeModule } from '@/ae/ae.module';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { PluginSyncState } from '@/mdw-sync/entities/plugin-sync-state.entity';
import {
  timelineDeployment,
  TIMELINE_DEPLOYMENT,
} from './timeline-likes.config';
import { TimelineLikesStore } from './timeline-likes.store';
import { TimelineLikesSync } from './timeline-likes-sync.service';
import { TimelineLikesBackfill } from './timeline-likes-backfill.service';
import { TimelineLikesPlugin } from './timeline-likes.plugin';
import { TimelineLikesController } from './timeline-likes.controller';

@Module({
  imports: [AeModule, TypeOrmModule.forFeature([Tx, PluginSyncState])],
  providers: [
    { provide: TIMELINE_DEPLOYMENT, useFactory: timelineDeployment },
    TimelineLikesStore,
    TimelineLikesSync,
    TimelineLikesBackfill,
    TimelineLikesPlugin,
  ],
  controllers: [TimelineLikesController],
  exports: [TimelineLikesPlugin],
})
export class TimelineLikesModule {}
