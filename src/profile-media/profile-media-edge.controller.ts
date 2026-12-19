import { PublishedImages } from './published-images.service';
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

export const PROFILE_IMAGE_EDGE_PATHS = [
  'profile-images/health',
  'profile-images/images/:cid/:file',
  'profile-images/published/:cid',
];

@Controller('profile-images')
@UseGuards(ProfileMediaGate)
export class ProfileMediaEdgeController {
  constructor(
    private readonly published: PublishedImages,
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
  @Get('published/:cid')
  @Header('Cache-Control', 'no-store')
  describe(@Param('cid') cid: string) {
    return this.published.describe(cid);
  }
  @Get('images/:cid/:file')
  async image(
    @Param('cid') cid: string,
    @Param('file') file: string,
    @Res() response: Response,
  ) {
    const location = await this.assets.image(cid, file);
    response.set('Cache-Control', 'no-store').redirect(302, location);
  }
}
