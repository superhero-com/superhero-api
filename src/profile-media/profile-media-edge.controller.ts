import {
  Controller,
  Get,
  Header,
  Headers,
  Param,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { ProfileMediaAuth } from './profile-media-auth.service';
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
    private readonly auth: ProfileMediaAuth,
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
    @Headers('authorization') header?: string,
  ) {
    response.set('Cache-Control', 'private, no-store');
    const location = await this.assets.image(
      cid,
      file,
      await this.auth.canView(header),
    );
    if (Buffer.isBuffer(location)) {
      response
        .set('X-Content-Type-Options', 'nosniff')
        .type('image/webp')
        .send(location);
      return;
    }
    response.redirect(302, location);
  }
}
