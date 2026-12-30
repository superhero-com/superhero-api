import {
  Controller,
  Get,
  Header,
  Param,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { ProfileMediaAssets } from './profile-media-assets.service';
import { ProfileMediaDatabase } from './profile-media-database.service';
import { ProfileMediaRemote } from './profile-media-remote.service';
import { ProfileMediaGate } from './profile-media.controller';

@Controller('profile-images')
@UseGuards(ProfileMediaGate)
export class ProfileMediaEdgeController {
  constructor(
    private readonly assets: ProfileMediaAssets,
    private readonly db: ProfileMediaDatabase,
    private readonly remote: ProfileMediaRemote,
  ) {}
  @Get('health')
  async health() {
    await this.db.query('SELECT 1');
    if (!(await this.remote.healthy()))
      throw new ServiceUnavailableException('Image worker unavailable');
    return { ready: true };
  }
  @Get('images/:cid/status')
  @Header('Cache-Control', 'no-store')
  visibility(@Param('cid') cid: string) {
    return this.assets.visibility(cid);
  }

  @Get('images/:cid/:file')
  async image(
    @Param('cid') cid: string,
    @Param('file') file: string,
    @Res() response: Response,
  ) {
    response.set('Cache-Control', 'private, no-store');
    const location = await this.assets.image(cid, file);
    response.redirect(302, location);
  }
}
