import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { ShortsAvailabilityService } from './shorts-availability.service';
import { ShortsApiPublicationService } from './shorts-api-publication.service';
import { ShortsHostedUploadsService } from './shorts-hosted-uploads.service';
import { ShortsAnalyticsService } from './shorts-analytics.service';
import { ShortsHostedAnalyticsService } from './shorts-hosted-analytics.service';
import { ShortsStreamingService } from './shorts-streaming.service';
import { ShortsHostingService } from './shorts-hosting.service';
import { ShortsHostedHostingService } from './shorts-hosted-hosting.service';

/** Complete readiness in order before background work can compete for SQL. */
@Injectable()
export class ShortsHostedBootstrapService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ShortsHostedBootstrapService.name);
  constructor(
    private readonly publication: ShortsApiPublicationService,
    private readonly uploads: ShortsHostedUploadsService,
    @Inject(ShortsAnalyticsService)
    private readonly analytics: ShortsHostedAnalyticsService,
    private readonly streaming: ShortsStreamingService,
    @Inject(ShortsHostingService)
    private readonly hosting: ShortsHostedHostingService,
    private readonly availability: ShortsAvailabilityService,
  ) {}
  async onApplicationBootstrap() {
    if (!this.availability.available) return;
    try {
      await this.publication.initialize();
      if (!this.availability.available) return;
      await this.uploads.initialize();
      if (!this.availability.available) return;
      await this.analytics.initialize();
      if (!this.availability.available) return;
      await this.streaming.initialize();
      if (!this.availability.available) return;
      await this.hosting.initialize();
      if (!this.availability.available) return;
    } catch {
      this.availability.disable();
      this.logger.warn(
        'Shorts disabled: hosted readiness failed. Check publication, upload, analytics and delivery configuration, then restart. The API will continue; Shorts operations return 503',
      );
      return;
    }
    this.analytics.start();
    this.streaming.start();
    this.hosting.start();
  }
}
