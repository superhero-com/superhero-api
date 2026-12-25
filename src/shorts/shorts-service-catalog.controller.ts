import { ProfileMediaAuth } from '../profile-media/profile-media-auth.service';
import { ShortsAvailabilityService } from './shorts-availability.service';
import { shortsStorageScope } from './shorts-runtime-scope';
import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  Headers,
  NotFoundException,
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
  constructor(
    private readonly shorts: ShortsService,
    @Optional() private readonly viewers?: ProfileMediaAuth,
  ) {}

  @Get('playback/:id/viewer')
  @Header('Cache-Control', 'no-store')
  async viewer(@Headers('x-viewer-digest') digest?: string) {
    if (!digest || !(await this.viewers?.viewerActive(digest)))
      throw new NotFoundException();
    return { allowed: true };
  }
  @Get('playback/:id')
  @Header('Cache-Control', 'no-store')
  async descriptor(
    @Param('id') id: string,
    @Headers('x-viewer-policy') policy?: string,
  ) {
    const descriptor = await this.shorts.playbackDescriptor(id);
    if (!(await this.shorts.requiresOptIn(id))) return descriptor;
    // Older streaming instances must never treat flagged content as public.
    if (policy !== 'nsfw-viewer-v1') throw new NotFoundException();
    return { ...descriptor, nsfw: true };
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
