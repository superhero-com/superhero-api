import { ProfileSpendQueueModule } from '../profile/profile-spend-queue.module';
import { ShortsServiceModule } from './shorts-service.module';
import {
  ShortsServiceGuard,
  ShortsServiceCatalogController,
  ShortsServiceStartupController,
} from './shorts-service-catalog.controller';
import {
  SHORTS_UPLOAD_POLICY,
  shortsUploadPolicyConfig,
  ShortsUploadPolicyService,
} from './shorts-upload-policy.service';
import { ShortsWorkerApiModule } from './shorts-worker-api.module';
import {
  ShortsHttpPublisherController,
  ShortsHttpPublisherCoordinator,
} from './shorts-http-publisher.controller';
import { ShortsStreamingService } from './shorts-streaming.service';
import { ShortsSafetyService } from './shorts-safety.service';
import {
  ShortsAnalyticsService,
  LocalShortsAnalyticsService,
} from './shorts-analytics.service';
import { ShortsLedgerService } from './shorts-ledger.service';
import { ShortsLabelsService } from './shorts-labels.service';
import { ShortsAuthService } from './shorts-auth.service';
import { ShortsAuthGuard } from './shorts-auth.guard';
import { ShortsUploadInterceptor } from './shorts-upload.interceptor';
import {
  DynamicModule,
  MiddlewareConsumer,
  Logger,
  Module,
  NestModule,
} from '@nestjs/common';
import { ShortsOriginMiddleware } from './shorts-origin.middleware';
import { ShortsCoreModule } from './shorts-core.module';
import { ShortsController } from './shorts.controller';
import { ShortsService } from './shorts.service';
import { ShortsHostingService } from './shorts-hosting.service';
import { ShortsMediaTransferClientService } from './shorts-media-transfer-client.service';
import { ShortsHlsReadbackService } from './shorts-hls-readback.service';
import { ShortsMediaService } from './shorts-media.service';
import { ShortsOriginalRestagingService } from './shorts-original-restaging.service';
import { ShortsDeliveryPreparationService } from './shorts-delivery-preparation.service';
import { ShortsDeliveryActivationService } from './shorts-delivery-activation.service';
import { ShortsDeliveryRetirementService } from './shorts-delivery-retirement.service';
import { ShortsPrivateInputRetirementService } from './shorts-private-input-retirement.service';
import { ShortsPrivateInputCleanupVerifierService } from './shorts-private-input-cleanup-verifier.service';
import {
  ShortsPrivateInputCleanupControlController,
  ShortsPrivateInputCleanupControlGuard,
} from './shorts-private-input-cleanup-control.controller';
import { ShortsInputReclamationService } from './shorts-input-reclamation.service';
import { ShortsStorageRecoveryService } from './shorts-storage-recovery.service';
import { ShortsDeliveryAcknowledgementService } from './shorts-delivery-acknowledgement.service';
import {
  ShortsStorageControlController,
  ShortsStorageControlGuard,
} from './shorts-storage-control.controller';
import { ShortsRecordsService } from './shorts-records.service';
import { ShortsWalletTransactionsService } from './shorts-wallet-transactions.service';
import { ShortsPlaybackEvidenceService } from './shorts-playback-evidence.service';
import { ShortsMeasurementMonitorService } from './shorts-measurement-monitor.service';
import { ShortsCommentsService } from './shorts-comments.service';
import {
  SHORTS_LIKE_SPONSOR_CONFIG,
  likeSponsorConfig,
  apiLikeSponsorConfig,
} from './shorts-like-sponsorship.config';
import { ShortsLikeSponsorshipRepository } from './shorts-like-sponsorship-repository.service';
import { ShortsLikeSponsorshipService } from './shorts-like-sponsorship.service';
import { ShortsLikeSponsorWorker } from './shorts-like-sponsor-worker.service';
import { ShortsApiLikeSponsorService } from './shorts-api-like-sponsor.service';

// Loaded by the opt-in feature module or the loopback-only development entrypoint.
@Module({
  imports: [ShortsCoreModule],
  controllers: [ShortsController],
  providers: [
    {
      provide: SHORTS_UPLOAD_POLICY,
      useFactory: () => shortsUploadPolicyConfig(),
    },
    ShortsUploadPolicyService,
    {
      provide: SHORTS_LIKE_SPONSOR_CONFIG,
      useFactory: () => likeSponsorConfig(),
    },
    ShortsLikeSponsorshipRepository,
    ShortsLikeSponsorshipService,
    ShortsCommentsService,
    ShortsRecordsService,
    ShortsWalletTransactionsService,
    ShortsPlaybackEvidenceService,
    ShortsMeasurementMonitorService,
    ShortsStreamingService,
    {
      provide: ShortsSafetyService,
      inject: [ShortsMediaTransferClientService],
      useFactory: (client: ShortsMediaTransferClientService) =>
        client.rescanEnabled ? null : new ShortsSafetyService(),
    },
    { provide: ShortsAnalyticsService, useClass: LocalShortsAnalyticsService },
    ShortsLabelsService,
    ShortsAuthService,
    ShortsAuthGuard,
    ShortsUploadInterceptor,
    ShortsMediaService,
    ShortsHlsReadbackService,
    ShortsMediaTransferClientService,
    ShortsService,
    ShortsHostingService,
  ],
})
export class ShortsTestnetModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(ShortsOriginMiddleware).forRoutes(ShortsController);
  }
  static async register(
    indexed = false,
    options: { operationsOnly?: boolean } = {},
  ): Promise<DynamicModule> {
    if (indexed) {
      if (!['ae_uat', 'ae_mainnet'].includes(process.env.AE_NETWORK_ID || ''))
        throw new Error(
          'Hosted Shorts indexing requires an explicit AE network',
        );
      const { ShortsIndexModule } = await import('./shorts-index.module');
      const { ShortsTipsModule } = await import('./shorts-tips.module');
      const { ShortsIndexService } = await import('./shorts-index.service');
      const { ShortsMetadataModule } = await import('./shorts-metadata.module');
      const { ShortsRateModule } = await import('./shorts-rate.module');
      const { ShortsSharedUploadsModule } =
        await import('./shorts-shared-uploads.module');
      const { ShortsHostedUploadsService } =
        await import('./shorts-hosted-uploads.service');
      const { ShortsHostedAnalyticsService } =
        await import('./shorts-hosted-analytics.service');
      const { ShortsApiPublicationBoundaryModule } =
        await import('./shorts-api-publication-boundary.module');
      const { ShortsApiPublicationService } =
        await import('./shorts-api-publication.service');
      const { ShortsHostedHostingService } =
        await import('./shorts-hosted-hosting.service');
      const { ShortsLifecycleJobsService } =
        await import('./shorts-lifecycle-jobs.service');
      const { ShortsStudioReadService } =
        await import('./shorts-studio-read.service');
      const { ShortsHostedBootstrapService } =
        await import('./shorts-hosted-bootstrap.service');
      const { ShortsFollowingService } =
        await import('./shorts-following.service');
      return {
        module: ShortsTestnetModule,
        controllers: [
          ShortsServiceCatalogController,
          ShortsServiceStartupController,
          ShortsHttpPublisherController,
          ShortsStorageControlController,
          ShortsPrivateInputCleanupControlController,
        ],
        imports: [
          (await import('../profile-media/profile-media-core.module'))
            .ProfileMediaCoreModule,
          ProfileSpendQueueModule,
          ShortsServiceModule,
          ShortsWorkerApiModule,
          ShortsIndexModule,
          ShortsTipsModule,
          ShortsRateModule,
          ShortsMetadataModule,
          ShortsSharedUploadsModule,
          ShortsApiPublicationBoundaryModule,
        ],
        providers: [
          {
            provide: SHORTS_LIKE_SPONSOR_CONFIG,
            useFactory: async () => {
              try {
                return await apiLikeSponsorConfig();
              } catch {
                new Logger('ShortsLikeSponsorship').warn(
                  'Like sponsorship unavailable: check PROFILE_CHAIN_NAME_PRIVATE_KEY and the Shorts network configuration. The API remains available.',
                );
                return { enabled: false, storage: 'api' };
              }
            },
          },
          ...(options.operationsOnly
            ? []
            : [ShortsLikeSponsorWorker, ShortsApiLikeSponsorService]),
          ShortsHttpPublisherCoordinator,
          ShortsServiceGuard,
          ShortsOriginalRestagingService,
          ShortsDeliveryAcknowledgementService,
          ShortsStorageControlGuard,
          ShortsDeliveryPreparationService,
          ShortsDeliveryActivationService,
          ShortsDeliveryRetirementService,
          ShortsPrivateInputRetirementService,
          ShortsPrivateInputCleanupVerifierService,
          ShortsPrivateInputCleanupControlGuard,
          ShortsInputReclamationService,
          ShortsStorageRecoveryService,
          ShortsFollowingService,
          ...(options.operationsOnly ? [] : [ShortsHostedBootstrapService]),
          ShortsApiPublicationService,
          ShortsStudioReadService,
          ShortsLifecycleJobsService,
          {
            provide: ShortsHostingService,
            useClass: ShortsHostedHostingService,
          },
          {
            provide: ShortsAnalyticsService,
            useClass: ShortsHostedAnalyticsService,
          },
          { provide: ShortsLedgerService, useExisting: ShortsIndexService },
          ShortsHostedUploadsService,
        ],
      };
    }
    if (process.env.NODE_ENV === 'production')
      throw new Error('Local ledger is unavailable in production');
    const { LocalShortsLedgerService } = await import('./local-ledger.service');
    return {
      module: ShortsTestnetModule,
      providers: [
        { provide: ShortsLedgerService, useClass: LocalShortsLedgerService },
      ],
    };
  }
}
