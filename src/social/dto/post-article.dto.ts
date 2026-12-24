import { ApiProperty } from '@nestjs/swagger';

export class PostArticleDto {
  @ApiProperty({
    description:
      'Article id: the post of its first version, whichever version this post is',
    example: '123_v3',
  })
  id: string;

  @ApiProperty({
    description: 'IPFS document of the newest version',
    example: 'ipfs:superhero:articles:bafy...',
  })
  reference: string;

  @ApiProperty({ description: 'Newest title' })
  title: string;

  @ApiProperty({ description: 'Newest excerpt, empty when there is none' })
  excerpt: string;

  @ApiProperty({
    description: 'Newest cover image',
    type: String,
    nullable: true,
    example: 'ipfs:superhero:images:bafy...',
  })
  cover: string | null;

  @ApiProperty({ type: 'string', format: 'date-time' })
  published_at: string;

  @ApiProperty({
    description: 'When the newest version was posted',
    type: 'string',
    format: 'date-time',
  })
  updated_at: string;

  @ApiProperty({
    description: 'Whether there is a newer version than the first',
  })
  edited: boolean;
}
