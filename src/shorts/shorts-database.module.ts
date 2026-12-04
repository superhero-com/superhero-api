import { Global, Module } from '@nestjs/common';
import { ShortsDatabaseService } from './shorts-database.service';
import { ShortsCleanupDatabaseService } from './shorts-cleanup-database.service';
import { ShortsAvailabilityService } from './shorts-availability.service';

// Uses a Shorts-only token. The primary API/indexer DataSource is unchanged.
// Import only in hosted/worker/provisioning paths, never the loopback demo.
@Global()
@Module({
  providers: [
    ShortsDatabaseService,
    ShortsCleanupDatabaseService,
    ShortsAvailabilityService,
  ],
  exports: [
    ShortsDatabaseService,
    ShortsCleanupDatabaseService,
    ShortsAvailabilityService,
  ],
})
export class ShortsDatabaseModule {}
