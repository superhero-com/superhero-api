import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { RateLimitGuard } from '@/api-core/guards/rate-limit.guard';
import { ArticleAuthService } from './article-auth.service';
import { ArticlesService } from './articles.service';
import {
  ArticleChallengeRequestDto,
  ArticleVerifyRequestDto,
  CreateArticleDto,
  ListArticlesDto,
  UpdateArticleDto,
} from './dto/article.dto';

@ApiTags('articles')
@Controller('articles')
export class ArticlesController {
  constructor(
    private readonly articles: ArticlesService,
    private readonly auth: ArticleAuthService,
  ) {}

  @Post('auth/challenge')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @ApiOperation({ summary: 'Message for the writer to sign' })
  challenge(
    @Body() body: ArticleChallengeRequestDto,
    @Headers('origin') origin?: string,
  ) {
    return this.auth.challenge(body.address, origin);
  }

  @Post('auth/verify')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @ApiOperation({
    summary: 'Exchange a signed challenge for a 30-minute token',
  })
  verify(@Body() body: ArticleVerifyRequestDto) {
    return this.auth.verify(body.id, body.signature);
  }

  @Post('auth/logout')
  @HttpCode(204)
  @ApiBearerAuth()
  async logout(@Headers('authorization') authorization?: string) {
    await this.auth.logout(authorization);
  }

  @Get()
  @ApiOperation({ summary: 'Published articles, newest first' })
  list(@Query() query: ListArticlesDto) {
    return this.articles.list(query);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'One article. Drafts only with the writer token.',
  })
  @ApiOkResponse({ description: 'The article with its Markdown body' })
  async get(
    @Param('id') id: string,
    @Headers('authorization') authorization?: string,
  ) {
    return this.articles.get(id, await this.auth.addressFor(authorization));
  }

  @Post()
  @UseGuards(RateLimitGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Save a new draft or publish' })
  async create(
    @Body() body: CreateArticleDto,
    @Headers('authorization') authorization?: string,
  ) {
    const author = await this.auth.requireAddress(authorization);
    return this.articles.create(author, body);
  }

  @Patch(':id')
  @UseGuards(RateLimitGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Edit, publish or link the sharing post (writer only)',
  })
  @ApiConflictResponse({
    description:
      '`error: post_not_indexed`: the sharing post is not indexed yet. Retry after `retryAfter` seconds.',
  })
  async update(
    @Param('id') id: string,
    @Body() body: UpdateArticleDto,
    @Headers('authorization') authorization?: string,
  ) {
    const author = await this.auth.requireAddress(authorization);
    return this.articles.update(id, author, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @UseGuards(RateLimitGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Delete (writer only). The sharing post stays on chain.',
  })
  async remove(
    @Param('id') id: string,
    @Headers('authorization') authorization?: string,
  ) {
    const author = await this.auth.requireAddress(authorization);
    await this.articles.remove(id, author);
  }
}
