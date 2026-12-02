import { Module } from '@nestjs/common';
import { REDIS_CONFIG } from '../configs/redis';
import { serviceKeys, serviceOrigin } from './shorts-service-protocol';
import {
  SHORTS_SERVICE_TRANSPORT,
  ShortsServiceTransport,
} from './shorts-service-transport';

@Module({
  providers: [
    {
      provide: SHORTS_SERVICE_TRANSPORT,
      useFactory: () => ({
        keys: serviceKeys(),
        audience: 'api',
        origin: serviceOrigin(process.env.SHORTS_SERVICE_URL),
        redis: REDIS_CONFIG,
      }),
    },
    ShortsServiceTransport,
  ],
  exports: [ShortsServiceTransport],
})
export class ShortsServiceModule {}
