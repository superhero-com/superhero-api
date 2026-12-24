import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { RateLimitGuard } from '@/api-core/guards/rate-limit.guard';
import { ProfileMediaAuth } from '@/profile-media/profile-media-auth.service';
import {
  PROFILE_MEDIA_CONFIG,
  ProfileMediaConfig,
} from '@/profile-media/profile-media.config';
import { IMAGE_REFERENCE_PREFIX } from '@/profile-media/image-reference';
import {
  ARTICLE_EDIT_PREFIX,
  ARTICLE_REFERENCE_PREFIX,
} from './article-reference';
import { ArticleDocuments } from './article-documents.service';
import { ArticleStorage } from './article-storage.service';
import { ArticlesReader } from './articles-reader.service';
import {
  ARTICLE_BODY_MAX_BYTES,
  ARTICLE_IMAGES_MAX,
} from './articles.constants';
import { ArticleDocumentDto, ListArticlesDto } from './dto/article.dto';

@ApiTags('articles')
@Controller('articles')
export class ArticlesController {
  constructor(
    private readonly reader: ArticlesReader,
    private readonly documents: ArticleDocuments,
    private readonly storage: ArticleStorage,
    private readonly auth: ProfileMediaAuth,
    @Inject(PROFILE_MEDIA_CONFIG) private readonly media: ProfileMediaConfig,
  ) {}

  @Get('config')
  @ApiOperation({ summary: 'Whether articles can be published here' })
  async config() {
    return {
      enabled: this.media.enabled && (await this.storage.healthy()),
      network: this.media.network ?? null,
      references: {
        article: ARTICLE_REFERENCE_PREFIX,
        image: IMAGE_REFERENCE_PREFIX,
        edit: ARTICLE_EDIT_PREFIX,
      },
      maxBodyBytes: ARTICLE_BODY_MAX_BYTES,
      maxImages: ARTICLE_IMAGES_MAX,
    };
  }

  @Get()
  @ApiOperation({ summary: 'Published articles, newest first, from chain' })
  list(@Query() query: ListArticlesDto) {
    return this.reader.list(query);
  }

  @Post('documents')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Pin an article document to IPFS. Returns the content and media for the Tipping post the writer signs.',
  })
  @ApiBadRequestResponse({
    description: 'Invalid document, or `supersedes` is not your own article',
  })
  @ApiConflictResponse({
    description: 'The `supersedes` article is not indexed yet; try again',
  })
  @ApiTooManyRequestsResponse({
    description: 'The hourly or daily limit of documents is reached',
  })
  @ApiServiceUnavailableResponse({
    description:
      'IPFS storage unavailable, or too many articles are being published',
  })
  async document(
    @Body() body: ArticleDocumentDto,
    @Headers('authorization') authorization?: string,
  ) {
    if (!this.media.enabled)
      throw new ServiceUnavailableException('Articles are unavailable');
    const owner = await this.auth.authenticate(authorization);
    return this.documents.create(owner, body);
  }

  @Get(':id/summary')
  @ApiOperation({
    summary: 'One article as the list shows it, without reading IPFS',
  })
  @ApiOkResponse({ description: 'The newest version of the article' })
  summary(@Param('id') id: string) {
    return this.reader.summary(id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One article with its Markdown body, from IPFS' })
  @ApiOkResponse({ description: 'The newest version of the article' })
  get(@Param('id') id: string) {
    return this.reader.get(id);
  }
}
