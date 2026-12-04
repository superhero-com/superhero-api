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
    let component = 'publication';
    try {
      await this.publication.initialize();
      if (!this.availability.available) return;
      component = 'uploads';
      await this.uploads.initialize();
      if (!this.availability.available) return;
      component = 'analytics';
      await this.analytics.initialize();
      if (!this.availability.available) return;
      component = 'streaming';
      await this.streaming.initialize();
      if (!this.availability.available) return;
      component = 'hosting';
      await this.hosting.initialize();
      if (!this.availability.available) return;
    } catch (error) {
      this.availability.disable(component, error);
      this.logger.warn(
        `Shorts disabled: ${component} readiness failed (${this.availability.startupStatus().failure!.reason}). Check its configuration and migrations, then restart. The API will continue; Shorts operations return 503`,
      );
      return;
    }
    this.analytics.start();
    this.streaming.start();
    this.hosting.start();
  }
}
