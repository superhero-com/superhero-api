import { shortsHostedConfigured } from '../shorts/shorts-hosted.config';
import { ShortsPrivateObjectsModule } from '../shorts/shorts-private-objects.module';
import { ShortsServiceModule } from '../shorts/shorts-service.module';
import { Module } from '@nestjs/common';
import { ShortsPrivateObjectsService } from '../shorts/shorts-private-objects.service';
import {
  PROFILE_MEDIA_CONFIG,
  profileMediaConfig,
} from './profile-media.config';
import { ProfileMediaDatabase } from './profile-media-database.service';
import { ProfileMediaAuth } from './profile-media-auth.service';
import {
  PROFILE_MEDIA_OBJECTS,
  ProfileMediaUploads,
} from './profile-media-uploads.service';
import { ProfileMediaRemote } from './profile-media-remote.service';

const hosted = shortsHostedConfigured();
@Module({
  imports: hosted ? [ShortsServiceModule, ShortsPrivateObjectsModule] : [],
  providers: [
    { provide: PROFILE_MEDIA_CONFIG, useFactory: profileMediaConfig },
    hosted
      ? {
          provide: PROFILE_MEDIA_OBJECTS,
          useExisting: ShortsPrivateObjectsService,
        }
      : { provide: PROFILE_MEDIA_OBJECTS, useValue: null },
    ProfileMediaDatabase,
    ProfileMediaAuth,
    ProfileMediaUploads,
    ProfileMediaRemote,
  ],
  exports: [
    PROFILE_MEDIA_CONFIG,
    ProfileMediaDatabase,
    ProfileMediaAuth,
    ProfileMediaUploads,
    ProfileMediaRemote,
  ],
})
export class ProfileMediaCoreModule {}
