import { ShortsAvailabilityService } from './shorts-availability.service';
import { shortsStorageScope } from './shorts-runtime-scope';
import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  Injectable,
  Optional,
  Param,
  Req,
  UseGuards,
} from '@nestjs/common';
import { IncomingMessage } from 'node:http';
import { ShortsService } from './shorts.service';
import { ShortsServiceTransport } from './shorts-service-transport';

/** Diagnosis remains reachable when optional startup disables the feature.
 * Authentication and replay protection still run before disclosing any status. */
@Controller('shorts/internal/health')
export class ShortsServiceStartupController {
  constructor(
    private readonly transport: ShortsServiceTransport,
    private readonly availability: ShortsAvailabilityService,
  ) {}
  @Get('startup')
  @Header('Cache-Control', 'no-store')
  async startup(@Req() request: IncomingMessage) {
    await this.transport.authenticate(request);
    return this.availability.startupStatus();
  }
}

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
      ...shortsStorageScope(this.shorts.chain),
    };
  }
}
