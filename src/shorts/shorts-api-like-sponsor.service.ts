import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import {
  LikeSponsorConfig,
  SHORTS_LIKE_SPONSOR_CONFIG,
} from './shorts-like-sponsorship.config';
import { ShortsLikeSponsorshipRepository } from './shorts-like-sponsorship-repository.service';
import { ShortsLikeSponsorWorker } from './shorts-like-sponsor-worker.service';
import { ShortsLikeSponsorshipService } from './shorts-like-sponsorship.service';
import { ShortsAvailabilityService } from './shorts-availability.service';

/** Start after chain/index module initialization, inside the normal API process. */
@Injectable()
export class ShortsApiLikeSponsorService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private warned = false;
  private readonly logger = new Logger(ShortsApiLikeSponsorService.name);
  constructor(
    @Inject(SHORTS_LIKE_SPONSOR_CONFIG)
    private readonly config: LikeSponsorConfig,
    private readonly repository: ShortsLikeSponsorshipRepository,
    private readonly worker: ShortsLikeSponsorWorker,
    private readonly admission: ShortsLikeSponsorshipService,
    private readonly availability: ShortsAvailabilityService,
  ) {}
  onApplicationBootstrap() {
    if (!this.config.release || !this.availability.available) return;
    this.timer = setInterval(() => this.retry(), 30000);
    this.timer.unref();
    this.retry();
  }
  private retry() {
    if (this.pending || this.stopped || !this.availability.available) return;
    this.pending = this.initialize().finally(() => {
      this.pending = undefined;
    });
  }
  async initialize() {
    try {
      await this.worker.initialize();
      if (this.stopped || !this.availability.available) return;
      await this.repository.initializeHosted();
      if (this.stopped || !this.availability.available) return;
      await this.admission.initialize();
      if (this.stopped || !this.availability.available) {
        this.admission.deactivate();
        return;
      }
      this.worker.start();
      clearInterval(this.timer);
    } catch {
      // Signing keys, raw transactions, SQL and upstream errors must not enter logs.
      this.admission.deactivate();
      if (!this.warned)
        this.logger.warn(
          'Like sponsorship unavailable: check its key, API database migration and mainnet/testnet node. The API and video services remain available.',
        );
      this.warned = true;
    }
  }
  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    this.admission.deactivate();
    await this.pending;
  }
}
