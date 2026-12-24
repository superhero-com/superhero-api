import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { IsAeAccountAddress } from '@/common/validation/request-validation';
import {
  ARTICLE_BODY_MAX_BYTES,
  ARTICLE_LANGUAGE_PATTERN,
  ARTICLE_LIST_DEFAULT_LIMIT,
  ARTICLE_LIST_MAX_LIMIT,
  ARTICLE_TITLE_MAX,
} from '../articles.constants';
import { ARTICLE_ID_PATTERN } from '../article-reference';

/**
 * Shape checks only. Limits that depend on the cleaned value (title length
 * after whitespace is folded, body bytes, image ownership) are checked in the
 * service.
 */
export class ArticleDocumentDto {
  @ApiProperty({ maxLength: ARTICLE_TITLE_MAX })
  @IsString()
  @MaxLength(ARTICLE_TITLE_MAX * 2)
  title: string;

  @ApiProperty({
    description: `Markdown, up to ${ARTICLE_BODY_MAX_BYTES} bytes. Images must be ipfs:superhero:images: references.`,
  })
  @IsString()
  @MaxLength(ARTICLE_BODY_MAX_BYTES * 2)
  body: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: 'ipfs:superhero:images:bafy...',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cover?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'en' })
  @IsOptional()
  @Matches(ARTICLE_LANGUAGE_PATTERN)
  language?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '1234_v3',
    description: 'The article this document is a new version of',
  })
  @IsOptional()
  @Matches(ARTICLE_ID_PATTERN)
  supersedes?: string | null;
}

export class ListArticlesDto {
  @ApiPropertyOptional({ description: 'Only articles by this ak_ address' })
  @IsOptional()
  @IsAeAccountAddress()
  author?: string;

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
