import 'dotenv/config';
import { DynamicModule, Logger, Module } from '@nestjs/common';
import { shortsHostedConfigured } from './shorts-hosted.config';
import { ShortsOptionalStartupModule } from './shorts-optional-startup.module';

// Keep imports lazy: disabled API instances must not load SQLite, signing keys,
// upload storage, chain clients, or Shorts reconciliation timers.
@Module({})
export class ShortsFeatureModule {
  static register(): DynamicModule {
    const configured = shortsHostedConfigured();
    if (process.env.ENABLE_SHORTS === 'true' && !configured)
      new Logger(ShortsFeatureModule.name).warn(
        'Shorts disabled: required network, media service, rate key or worker credentials are missing or invalid. Configure the settings in src/shorts/CONFIGURATION.md and restart; the API will continue without Shorts',
      );
    return {
      module: ShortsFeatureModule,
      imports: configured
        ? [
            ShortsOptionalStartupModule,
            import('./shorts.module').then((m) =>
              m.ShortsTestnetModule.register(true),
            ),
          ]
        : [],
    };
  }
}
