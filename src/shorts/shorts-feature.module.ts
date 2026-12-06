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
    if (
      !configured &&
      [
        process.env.SHORTS_SERVICE_URL,
        process.env.SHORTS_SERVICE_ENVIRONMENT,
        process.env.SHORTS_SERVICE_SECRET,
      ].some(Boolean)
    )
      new Logger(ShortsFeatureModule.name).warn(
        'Shorts disabled: required network or media service settings are missing or invalid. Configure the settings in src/shorts/CONFIGURATION.md and restart; the API will continue without Shorts',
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
