import { Module } from '@nestjs/common';
import { ShortsPrivateObjectsService } from './shorts-private-objects.service';
import { ShortsRemoteObjectsService } from './shorts-remote-objects.service';
import { ShortsServiceModule } from './shorts-service.module';

@Module({
  imports: [ShortsServiceModule],
  providers: [
    {
      provide: ShortsPrivateObjectsService,
      useClass: ShortsRemoteObjectsService,
    },
  ],
  exports: [ShortsPrivateObjectsService],
})
export class ShortsPrivateObjectsModule {}
