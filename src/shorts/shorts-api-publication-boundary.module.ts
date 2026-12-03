import { Module } from '@nestjs/common';
import { ShortsPublicationsModule } from './shorts-publications.module';
import { ShortsApiPublicationBoundaryService } from './shorts-api-publication-boundary.service';

// Only the API imports this module. The isolated signer keeps its restricted
// function client and never receives the journal repository or API login.
@Module({
  imports: [ShortsPublicationsModule],
  providers: [ShortsApiPublicationBoundaryService],
  exports: [ShortsApiPublicationBoundaryService],
})
export class ShortsApiPublicationBoundaryModule {}
