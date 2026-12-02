import { ShortsAvailabilityService } from './shorts-availability.service';
import { shortsRuntimeScope } from './shorts-runtime-scope';
import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  Injectable,
  Optional,
  Param,
  UseGuards,
} from '@nestjs/common';
import { ShortsService } from './shorts.service';
import { ShortsServiceTransport } from './shorts-service-transport';

@Injectable()
export class ShortsServiceGuard implements CanActivate {
  constructor(
    private readonly transport: ShortsServiceTransport,
    @Optional() private readonly availability?: ShortsAvailabilityService,
  ) {}
  async canActivate(context: ExecutionContext) {
    await this.transport.authenticate(context.switchToHttp().getRequest());
    this.availability?.assertAvailable();
    return true;
  }
}
@Controller('shorts/internal/catalog')
@UseGuards(ShortsServiceGuard)
export class ShortsServiceCatalogController {
  constructor(private readonly shorts: ShortsService) {}
  @Get('playback/:id')
  @Header('Cache-Control', 'no-store')
  descriptor(@Param('id') id: string) {
    return this.shorts.playbackDescriptor(id);
  }
  @Get('playback/:id/versions/:key')
  @Header('Cache-Control', 'no-store')
  version(@Param('id') id: string, @Param('key') key: string) {
    return this.shorts.playbackVersion(id, key);
  }
  @Get('playback/:id/prepared/:key')
  @Header('Cache-Control', 'no-store')
  prepared(@Param('id') id: string, @Param('key') key: string) {
    return this.shorts.playbackPackage(id, key);
  }
  @Get('playback/:id/generations/:job')
  @Header('Cache-Control', 'no-store')
  generation(@Param('id') id: string, @Param('job') job: string) {
    return this.shorts.playbackGeneration(id, job);
  }
  @Get('playback/:id/generations/:job/prepared/:key')
  @Header('Cache-Control', 'no-store')
  generationPackage(
    @Param('id') id: string,
    @Param('job') job: string,
    @Param('key') key: string,
  ) {
    return this.shorts.generationPackage(id, job, key);
  }
  @Get('health/playback')
  @Header('Cache-Control', 'no-store')
  async health() {
    return {
      ...(await this.shorts.playbackHealth()),
      ...shortsRuntimeScope(this.shorts.chain),
    };
  }
}
