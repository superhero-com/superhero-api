import { ApiProperty } from '@nestjs/swagger';

export class TimelinePostLikesDto {
  @ApiProperty({ example: '42_v3' })
  id: string;

  @ApiProperty({
    type: 'integer',
    description: 'Wallets that currently like the post',
  })
  count: number;

  @ApiProperty({
    description: 'Whether `wallet` likes the post; false when none was given',
  })
  liked: boolean;
}

export class TimelineLikesDto {
  @ApiProperty({ example: 'ae_mainnet' })
  network: string;

  @ApiProperty({ description: 'The indexed likes contract', example: 'ct_...' })
  contract: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The viewer `liked` refers to',
  })
  wallet: string | null;

  @ApiProperty({
    type: 'integer',
    description: 'Every like up to this height is counted; newer ones may be',
  })
  indexed_height: number;

  @ApiProperty({
    type: [TimelinePostLikesDto],
    description: 'In the order requested, without duplicates',
  })
  posts: TimelinePostLikesDto[];
}
