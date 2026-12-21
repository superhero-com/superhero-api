import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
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
  @ApiOperation({
    summary:
      "Published articles, newest first, or with `status=draft` the signed-in writer's drafts",
  })
  async list(
    @Query() query: ListArticlesDto,
    @Res({ passthrough: true }) response: Response,
    @Headers('authorization') authorization?: string,
  ) {
    if (query.status !== 'draft') return this.articles.list(query);
    response.setHeader('Cache-Control', 'private, no-store');
    // The writer comes from the session alone, so nobody lists another's drafts.
    const author = await this.auth.requireAddress(authorization);
    if (query.author && query.author !== author)
      throw new ForbiddenException('You can only list your own drafts.');
    return this.articles.list({ ...query, author });
  }

  @Get(':id')
  @ApiOperation({
    summary: 'One article. Drafts only with the writer token.',
  })
  @ApiOkResponse({ description: 'The article with its Markdown body' })
  async get(
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
    @Headers('authorization') authorization?: string,
  ) {
    // A token can unlock a draft, so no shared cache may keep or reuse it.
    response.vary('Authorization');
    if (authorization) response.setHeader('Cache-Control', 'private, no-store');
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
