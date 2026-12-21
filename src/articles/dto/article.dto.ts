import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { IsAeAccountAddress } from '@/common/validation/request-validation';
import {
  ARTICLE_BODY_MAX_BYTES,
  ARTICLE_COVER_URL_MAX,
  ARTICLE_LANGUAGE_PATTERN,
  ARTICLE_LIST_DEFAULT_LIMIT,
  ARTICLE_LIST_MAX_LIMIT,
  ARTICLE_LIST_STATUSES,
  ARTICLE_POST_ID_PATTERN,
  ARTICLE_TITLE_MAX,
  ARTICLE_WRITER_STATUSES,
  type ArticleListStatus,
  type ArticleWriterStatus,
} from '../articles.constants';

const isDefined = (_: unknown, value: unknown) => value !== undefined;

/**
 * Shape checks only. Limits that depend on the cleaned value (title length
 * after whitespace is folded, body bytes, cover address) are checked in the
 * service, so these bounds leave room for what cleaning removes.
 */
export class CreateArticleDto {
  @ApiProperty({ maxLength: ARTICLE_TITLE_MAX })
  @IsString()
  @MaxLength(ARTICLE_TITLE_MAX * 2)
  title: string;

  @ApiProperty({
    description: `Markdown, up to ${ARTICLE_BODY_MAX_BYTES} bytes. May be empty in a draft.`,
  })
  @IsString()
  @MaxLength(ARTICLE_BODY_MAX_BYTES * 2)
  body: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: ARTICLE_COVER_URL_MAX,
  })
  @IsOptional()
  @IsString()
  @MaxLength(ARTICLE_COVER_URL_MAX)
  cover_url?: string | null;

  @ApiPropertyOptional({ enum: ARTICLE_WRITER_STATUSES, default: 'draft' })
  @ValidateIf(isDefined)
  @IsIn(ARTICLE_WRITER_STATUSES)
  status?: ArticleWriterStatus;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'en' })
  @IsOptional()
  @Matches(ARTICLE_LANGUAGE_PATTERN)
  language?: string | null;
}

/** Only `cover_url` and `language` may be null; null clears them. */
export class UpdateArticleDto extends PartialType(CreateArticleDto, {
  skipNullProperties: false,
}) {
  @ApiPropertyOptional({
    example: '1234_v3',
    description: 'The sharing post of a published article. Set once.',
  })
  @ValidateIf(isDefined)
  @Matches(ARTICLE_POST_ID_PATTERN)
  post_id?: string;
}

export class ListArticlesDto {
  @ApiPropertyOptional({
    description:
      'Only articles by this ak_ address. With `status=draft`, only the signed-in writer.',
  })
  @IsOptional()
  @IsAeAccountAddress()
  author?: string;

  @ApiPropertyOptional({
    enum: ARTICLE_LIST_STATUSES,
    default: 'published',
    description: "`draft` lists the signed-in writer's drafts (bearer token).",
  })
  @IsOptional()
  @IsIn(ARTICLE_LIST_STATUSES)
  status?: ArticleListStatus;

  @ApiPropertyOptional({
    type: Number,
    default: ARTICLE_LIST_DEFAULT_LIMIT,
    minimum: 1,
    maximum: ARTICLE_LIST_MAX_LIMIT,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(ARTICLE_LIST_MAX_LIMIT)
  limit?: number;

  @ApiPropertyOptional({ description: '`next_cursor` from the previous page' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;
}

export class ArticleChallengeRequestDto {
  @ApiProperty({ example: 'ak_...' })
  @IsAeAccountAddress()
  address: string;
}

export class ArticleVerifyRequestDto {
  @ApiProperty()
  @IsString()
  @MaxLength(64)
  id: string;

  @ApiProperty({ description: 'Hex or sg_ signature of the challenge message' })
  @IsString()
  @MaxLength(256)
  signature: string;
}
