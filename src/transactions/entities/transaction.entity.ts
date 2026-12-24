import { IPriceDto } from '@/tokens/dto/price.dto';
import { BigNumberTransformer } from '@/utils/BigNumberTransformer';
import BigNumber from 'bignumber.js';
import {
  AfterLoad,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
} from 'typeorm';
import {
  buildRowPrices,
  TRANSACTION_PRICE_FIELDS,
} from '../utils/transaction-prices';

// The order responses have always had; toJSON keeps it.
const RESPONSE_FIELDS = [
  'tx_hash',
  'sale_address',
  'tx_type',
  'block_height',
  'verified',
  'address',
  'volume',
  'protocol_reward',
  'amount',
  'unit_price',
  'previous_buy_price',
  'buy_price',
  'sell_price',
  'total_supply',
  'market_cap',
  'created_at',
];

@Entity({
  name: 'transactions',
})
@Index('IDX_TRANSACTION_SALE_ADDRESS_CREATED_AT', [
  'sale_address',
  'created_at',
])
@Index('IDX_TRANSACTION_SALE_ADDRESS_BLOCK_HEIGHT_CREATED_AT', [
  'sale_address',
  'block_height',
  'created_at',
])
@Index('IDX_TRANSACTION_ADDRESS_BLOCK_HEIGHT', ['address', 'block_height'])
@Index('IDX_TRANSACTION_CREATED_AT_ADDRESS_TYPE', [
  'created_at',
  'address',
  'tx_type',
])
@Index('IDX_TRANSACTION_SALE_ADDRESS_TX_TYPE', ['sale_address', 'tx_type'])
// Expression index TypeORM can't declare; created by migration 1718900000036.
@Index('IDX_TRANSACTION_SALE_ADDRESS_PRICE_AE', { synchronize: false })
// Partial DESC index TypeORM can't declare; created by migration 1718900000048.
@Index('IDX_TRANSACTION_SALE_ADDRESS_BUY_PRICE_AE', { synchronize: false })
export class Transaction {
  @PrimaryColumn()
  tx_hash: string;

  @Index()
  @Column()
  sale_address: string;

  @Column()
  tx_type: string; // buy/sell/create_community

  @Column()
  block_height: number;

  @Column({
    default: false,
  })
  verified: boolean; // If this transaction is verified

  @Index()
  @Column()
  address: string; // Address of the user who made this transaction

  @Column({
    default: 0n,
    type: 'numeric',
    transformer: BigNumberTransformer,
  })
  volume: BigNumber; // Total Units was bought/sold

  @Column({
    default: 0n,
    type: 'numeric',
    transformer: BigNumberTransformer,
  })
  protocol_reward: BigNumber; // Protocol reward for this transaction

  // The five price objects below are rebuilt from the numeric columns on load.
  // No query may name their json columns: the next release drops them, and this
  // one must still run if that release is rolled back.
  @Column({
    type: 'json',
    nullable: true,
    select: false,
    insert: false,
    update: false,
  })
  amount: IPriceDto; // Total spent/received amount

  @Column({
    type: 'json',
    nullable: true,
    select: false,
    insert: false,
    update: false,
  })
  unit_price: IPriceDto; // Unit price of this transaction
  //
  @Column({
    type: 'json',
    nullable: true,
    select: false,
    insert: false,
    update: false,
  })
  previous_buy_price!: IPriceDto; // Previous buy price before this transaction

  @Column({
    type: 'json',
    nullable: true,
    select: false,
    insert: false,
    update: false,
  })
  buy_price: IPriceDto; // Buy price of this transaction

  @Column({
    type: 'json',
    nullable: true,
  })
  sell_price!: IPriceDto; // TODO: remove

  @Column({
    default: 0n,
    type: 'numeric',
    transformer: BigNumberTransformer,
  })
  total_supply: BigNumber; // Total supply of the token at the time of this transaction

  @Column({
    type: 'json',
    nullable: true,
    select: false,
    insert: false,
    update: false,
  })
  market_cap!: IPriceDto; // Market cap data at the time of this transaction

  @Index()
  @CreateDateColumn({
    type: 'timestamp',
    default: () => 'CURRENT_TIMESTAMP(6)',
  })
  public created_at: Date;

  @Column({ type: 'numeric', nullable: true })
  amount_ae: string | null;

  @Column({ type: 'numeric', nullable: true })
  unit_price_ae: string | null;

  @Column({ type: 'numeric', nullable: true })
  previous_buy_price_ae: string | null;

  @Column({ type: 'numeric', nullable: true })
  buy_price_ae: string | null;

  @Column({ type: 'numeric', nullable: true })
  market_cap_ae: string | null;

  // AE to fiat, as used when the trade was priced.
  @Column({ type: 'numeric', nullable: true })
  rate_usd: string | null;

  @Column({ type: 'numeric', nullable: true })
  rate_eur: string | null;

  @Column({ type: 'numeric', nullable: true })
  rate_aud: string | null;

  @Column({ type: 'numeric', nullable: true })
  rate_brl: string | null;

  @Column({ type: 'numeric', nullable: true })
  rate_cad: string | null;

  @Column({ type: 'numeric', nullable: true })
  rate_chf: string | null;

  @Column({ type: 'numeric', nullable: true })
  rate_gbp: string | null;

  @Column({ type: 'numeric', nullable: true })
  rate_xau: string | null;

  @AfterLoad()
  protected loadPrices(): void {
    const prices = buildRowPrices(this as Record<string, unknown>);
    if (prices) {
      Object.assign(this, prices);
    }
  }

  toJSON(): Record<string, unknown> {
    const fields = this as Record<string, unknown>;
    const json: Record<string, unknown> = {};
    for (const key of RESPONSE_FIELDS) {
      if (key in fields) {
        json[key] = fields[key];
      }
    }
    for (const [key, value] of Object.entries(fields)) {
      if (!(key in json) && !TRANSACTION_PRICE_FIELDS.includes(key)) {
        json[key] = value;
      }
    }
    return json;
  }
}
