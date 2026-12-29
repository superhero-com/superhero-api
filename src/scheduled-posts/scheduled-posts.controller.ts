import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  Headers,
  Inject,
  Injectable,
  Param,
  ParseUUIDPipe,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { ProfileMediaAuth } from '../profile-media/profile-media-auth.service';
import { shortsClientIdentity } from '../shorts/shorts-rate.config';
import {
  SCHEDULED_POSTS_CONFIG,
  ScheduledPostsConfig,
} from './scheduled-posts.config';
import {
  ApproveDto,
  QuoteDto,
  ScheduleChallengeDto,
  ScheduleVerifyDto,
  TextDto,
  TimeDto,
} from './scheduled-posts.dto';
import { Access, ScheduledPostsService } from './scheduled-posts.service';

@Injectable()
export class ScheduledPostsGate implements CanActivate {
  private readonly client = shortsClientIdentity();
  constructor(
    private readonly auth: ProfileMediaAuth,
    @Inject(SCHEDULED_POSTS_CONFIG)
    private readonly config: ScheduledPostsConfig,
  ) {}
  async canActivate(context: ExecutionContext) {
    if (!this.config.enabled)
      throw new ServiceUnavailableException({
        code: 'off',
        message: 'Scheduling is not available',
      });
    const client = this.client(context.switchToHttp().getRequest<Request>());
    await this.auth.rate(`scheduled:${client}`, 120, 60);
    // By client, not by author: a quote needs no proof of the wallet, so a
    // limit per author would let anyone use up someone else's.
    if (context.getHandler() === ScheduledPostsController.prototype.quote)
      await this.auth.rate(`scheduled:quote:${client}`, 60, 3600);
    return true;
  }
}

@ApiTags('Scheduled posts')
@Controller('scheduled-posts')
export class ScheduledPostsController {
  constructor(
    private readonly posts: ScheduledPostsService,
    private readonly auth: ProfileMediaAuth,
  ) {}

  /** The browser that made a quote holds its token; others sign in. */
  private async access(header?: string): Promise<Access> {
    const token = /^Schedule ([a-f0-9]{64})$/.exec(header ?? '')?.[1];
    return token
      ? { token }
      : { address: await this.auth.authenticate(header, 'schedule') };
  }

  @Get('config')
  config() {
    return this.posts.describe();
  }

  @Post('auth/challenge')
  @UseGuards(ScheduledPostsGate)
  challenge(
    @Body() body: ScheduleChallengeDto,
    @Headers('origin') origin?: string,
  ) {
    return this.auth.challenge(body.address, 'schedule', origin);
  }

  @Post('auth/verify')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ScheduledPostsGate)
  async verify(@Body() body: ScheduleVerifyDto) {
    const { token, address, expiresAt } = await this.auth.verify(
      body.id,
      body.signature,
      'schedule',
    );
    return { token, address, expiresAt };
  }

  @Post('quote')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ScheduledPostsGate)
  quote(@Body() body: QuoteDto) {
    return this.posts.quote(body);
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ScheduledPostsGate)
  async list(@Headers('authorization') header?: string) {
    return this.posts.list(await this.auth.authenticate(header, 'schedule'));
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ScheduledPostsGate)
  async get(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('authorization') header?: string,
  ) {
    return this.posts.get(id, await this.access(header));
  }

  @Post(':id/approve')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ScheduledPostsGate)
  async approve(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: ApproveDto,
    @Headers('authorization') header?: string,
  ) {
    return this.posts.approve(id, await this.access(header), body);
  }

  @Post(':id/cancel')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ScheduledPostsGate)
  async cancel(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('authorization') header?: string,
  ) {
    return this.posts.cancel(id, await this.access(header));
  }

  @Post(':id/time')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ScheduledPostsGate)
  async time(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: TimeDto,
    @Headers('authorization') header?: string,
  ) {
    return this.posts.setTime(id, await this.access(header), body.publishAt);
  }

  @Post(':id/text')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(ScheduledPostsGate)
  async text(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: TextDto,
    @Headers('authorization') header?: string,
  ) {
    return this.posts.setText(id, await this.access(header), body);
  }
}
