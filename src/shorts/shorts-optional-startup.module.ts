import { Global, Module } from '@nestjs/common';
import { SHORTS_OPTIONAL_STARTUP } from './shorts-availability.service';

/** Imported only by the optional feature in the main API process. */
@Global()
@Module({
  providers: [{ provide: SHORTS_OPTIONAL_STARTUP, useValue: true }],
  exports: [SHORTS_OPTIONAL_STARTUP],
})
export class ShortsOptionalStartupModule {}
