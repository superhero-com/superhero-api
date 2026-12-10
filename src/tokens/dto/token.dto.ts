import { ApiProperty } from '@nestjs/swagger';
import { PriceDto } from './price.dto';
import { TokenPerformanceDto } from './token-performance.dto';
import { CollectionInfoDto } from './collection-info.dto';

export class TokenDto {
  @ApiProperty()
  id: number;

  @ApiProperty()
  network_id: string;

  @ApiProperty()
  factory_address: string;

  @ApiProperty()
  sale_address: string;

  @ApiProperty()
  create_tx_hash: string;

  @ApiProperty()
  creator_address: string;

  @ApiProperty()
  dao_address: string;

  @ApiProperty()
  owner_address: string;

  @ApiProperty()
  beneficiary_address: string;

  @ApiProperty()
  bonding_curve_address: string;

  @ApiProperty()
  collection: string;

  @ApiProperty({
    description:
      "Resolved metadata for the token's collection, or null when the " +
      'token has no collection / the collection is unknown to the factory.',
    type: () => CollectionInfoDto,
    nullable: true,
  })
  collection_info: CollectionInfoDto | null;

  @ApiProperty()
  metaInfo: Record<string, string>;

  @ApiProperty()
  unlisted: boolean;

  @ApiProperty()
  last_sync_tx_count: number;

  @ApiProperty()
  tx_count: number;

  /**
   * Basic Token Info
   */
  @ApiProperty()
  address: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  symbol: string;

  @ApiProperty()
  decimals: string;

  @ApiProperty()
  rank: number;

  @ApiProperty()
  holders_count: number;

  @ApiProperty()
  price: string;

  @ApiProperty()
  price_data: PriceDto;

  @ApiProperty()
  sell_price: string;

  @ApiProperty()
  sell_price_data: PriceDto;

  @ApiProperty()
  market_cap: string;

  @ApiProperty()
  market_cap_data: PriceDto;

  @ApiProperty()
  total_supply: string;

  @ApiProperty({
    nullable: true,
    deprecated: true,
    description: 'Always null. Use total_supply.',
  })
  circulating_supply: string | null;

  @ApiProperty()
  dao_balance: string;

  @ApiProperty()
  trending_score: number;

  @ApiProperty()
  trending_score_update_at: Date;

  @ApiProperty({ type: () => TokenPerformanceDto, nullable: true })
  performance: TokenPerformanceDto;

  @ApiProperty()
  public created_at: Date;
}
