import { Injectable } from '@nestjs/common';
import { ShortsDatabaseService } from './shorts-database.service';
import { ShortsPublicationsService } from './shorts-publications.service';
import {
  PublishingDeployment,
  ShortsPublicationBoundaryService,
} from './shorts-publication-boundary.service';

/** API-owned journal access. The SQL entrypoint rejects all signing operations. */
@Injectable()
export class ShortsApiPublicationBoundaryService extends ShortsPublicationBoundaryService {
  protected readonly functionName = 'shorts_api_publication';
  constructor(
    db: ShortsDatabaseService,
    private readonly journal: ShortsPublicationsService,
  ) {
    super(db);
  }
  async initialize(deployment: PublishingDeployment) {
    await this.journal.initialize(
      deployment.storage
        ? {
            network: deployment.scope.network,
            contract: deployment.storage.contract,
          }
        : deployment.scope,
      deployment.storage?.sourceHash ?? deployment.sourceHash,
      deployment.operator,
      deployment.policy,
    );
  }
}
