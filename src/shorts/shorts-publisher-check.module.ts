import { Inject, Injectable, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DATABASE_CONFIG } from '../configs/database';
import { ShortsPublicationBoundaryModule } from './shorts-publication-boundary.module';
import { ShortsPublicationBoundaryService } from './shorts-publication-boundary.service';
import { ShortsPublisherNodeService } from './shorts-publisher-node.service';
import {
  SHORTS_PUBLISHER_CONFIG,
  ShortsPublisherConfig,
  shortsPublisherConfig,
} from './shorts-publisher.config';

// Paused contracts may be inspected here. The signing process still requires
// enabled publishing at startup and before every signing/broadcast attempt.
@Injectable()
export class ShortsPublisherCheckNodeService extends ShortsPublisherNodeService {
  constructor(@Inject(SHORTS_PUBLISHER_CONFIG) config: ShortsPublisherConfig) {
    super(config);
  }
  async onModuleInit() {
    await this.initializeClient();
  }
}

@Injectable()
export class ShortsPublisherCheckService {
  constructor(
    @Inject(SHORTS_PUBLISHER_CONFIG)
    private readonly config: ShortsPublisherConfig,
    private readonly boundary: ShortsPublicationBoundaryService,
    private readonly node: ShortsPublisherCheckNodeService,
  ) {}
  async check() {
    const binding = await this.boundary.verify(this.config, 'publisher');
    if (typeof binding.paused !== 'boolean')
      throw new Error(
        'Apply the mainnet publication migration before checking readiness',
      );
    const status = await this.node.readiness();
    return {
      ...status,
      journalPaused: binding.paused,
      ready:
        status.contractPublishingEnabled && status.funded && !binding.paused,
    };
  }
}

@Module({
  imports: [
    TypeOrmModule.forRoot({
      ...DATABASE_CONFIG,
      synchronize: false,
      autoLoadEntities: false,
      logging: false,
      extra: {
        ...DATABASE_CONFIG.extra,
        max: 2,
        min: 0,
        statement_timeout: 15000,
        lock_timeout: 5000,
      },
    }),
    ShortsPublicationBoundaryModule,
  ],
  providers: [
    {
      provide: SHORTS_PUBLISHER_CONFIG,
      useFactory: () => shortsPublisherConfig(),
    },
    ShortsPublisherCheckNodeService,
    ShortsPublisherCheckService,
  ],
})
export class ShortsPublisherCheckModule {}
