import { Module } from '@nestjs/common';
import { ShortsIndexModule } from './shorts-index.module';
import { ShortsTipsService } from './shorts-tips.service';

@Module({
  imports: [ShortsIndexModule],
  providers: [
    ShortsTipsService,
    { provide: 'SHORTS_TIPS', useExisting: ShortsTipsService },
  ],
  exports: [ShortsTipsService, 'SHORTS_TIPS'],
})
export class ShortsTipsModule {}
