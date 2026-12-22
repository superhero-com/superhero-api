import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Query,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Encoding, isAddressValid } from '@aeternity/aepp-sdk';
import { TimelineLikesStore } from './timeline-likes.store';
import { validPostId } from './timeline-likes.config';
import { TimelineLikesDto } from './timeline-likes.dto';

@ApiTags('Timeline likes')
@Controller('timeline-likes')
export class TimelineLikesController {
  constructor(private readonly store: TimelineLikesStore) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary:
      'Read post like counts and optional viewer membership in a single batch',
  })
  @ApiQuery({
    name: 'ids',
    description: '1–50 comma-separated canonical post IDs',
  })
  @ApiQuery({ name: 'wallet', required: false })
  @ApiOkResponse({ type: TimelineLikesDto })
  @ApiServiceUnavailableResponse({
    description:
      'Likes are disabled on this network, or their first sync is unfinished',
  })
  read(@Query('ids') ids: string, @Query('wallet') wallet?: string) {
    const posts = typeof ids === 'string' ? ids.split(',') : [];
    if (!posts.length || posts.length > 50 || !posts.every(validPostId)) {
      throw new BadRequestException('Expected 1–50 canonical post IDs');
    }
    if (
      wallet !== undefined &&
      (typeof wallet !== 'string' ||
        !isAddressValid(wallet, Encoding.AccountAddress))
    ) {
      throw new BadRequestException('Invalid viewer address');
    }
    return this.store.read([...new Set(posts)], wallet);
  }
}
