import { BigNumberTransformer } from '@/utils/BigNumberTransformer';
import {
  NOSTR_ROOM_STATES,
  NostrRoomState,
} from '@/token-gated-rooms/enums/nostr-room-state.enum';
import { BigNumber } from 'bignumber.js';
import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
} from 'typeorm';
import { IPriceDto } from '../dto/price.dto';

// Postgres int4 max -- safely outside any real rank (real ranks are ≤ the
// count of unlisted=false tokens). The rank of a token with no `token_rank`
// row yet, so it sorts last, not first, under `rank ASC`.
export const UNRANKED_TOKEN_RANK = 2147483647;

// Raw `token.*` selects ignore `select: false`.
export function withoutHolderSyncColumns<T extends object>(row: T) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { holder_trade_version, holder_repair_id, ...rest } = row as T &
    Partial<Pick<Token, 'holder_trade_version' | 'holder_repair_id'>>;
  return rest;
}

// Backs the home feed's token-creation source (`unlisted = false ORDER BY
// created_at DESC`), which previously had no covering index on this table.
@Index('IDX_TOKEN_UNLISTED_CREATED_AT', ['unlisted', 'created_at'])
// Expression index on UPPER(symbol) for trend-mention lookups; TypeORM can't
// declare it, so migration 1718900000039 creates it.
@Index('IDX_TOKEN_UPPER_SYMBOL', { synchronize: false })
@Index('idx_token_pending_holder_repair', ['sale_address'], {
  where: 'holder_repair_id IS NOT NULL',
})
@Index('idx_token_room_holder_scan', ['sale_address'], {
  where: 'has_nostr_room AND holder_repair_id IS NULL',
})
@Entity({ name: 'token' })
export class Token {
  @PrimaryColumn()
  sale_address: string;

  @Index()
  @Column({
    default: false,
  })
  unlisted: boolean;

  @Column({
    nullable: true,
  })
  last_tx_hash: string;

  @Column({
    nullable: true,
  })
  last_sync_block_height: number;

  @Column({
    default: 0,
  })
  last_sync_tx_count: number;

  @Column({
    default: 0,
  })
  tx_count: number;

  @Column({
    default: 0,
  })
  holders_count: number;

  @Column({ type: 'bigint', default: 0, select: false })
  holder_trade_version: string;

  @Column({ type: 'uuid', nullable: true, select: false })
  holder_repair_id: string | null;

  @Index()
  @Column({
    nullable: true,
  })
  factory_address: string;

  @Column({
    nullable: true,
  })
  create_tx_hash: string;

  @Column({
    nullable: true,
  })
  dao_address: string;

  @Index()
  @Column({
    default: null,
  })
  creator_address: string;

  @Column({
    default: null,
  })
  beneficiary_address: string;

  @Column({
    default: null,
  })
  bonding_curve_address: string;

  @Column({
    default: 0n,
    type: 'numeric',
    transformer: BigNumberTransformer,
  })
  dao_balance: BigNumber;

  @Index()
  @Column({
    default: null,
  })
  owner_address: string;

  /**
   * Basic Token Info
   */
  @Index()
  @Column({
    default: null,
  })
  address: string;

  @Index()
  @Column()
  name: string;

  @Index()
  @Column()
  symbol: string;

  @Column({
    default: 18,
    type: 'bigint',
  })
  decimals: string;

  @Column({
    nullable: true,
  })
  collection: string;

  @Column({
    default: 0n,
    type: 'numeric',
    transformer: BigNumberTransformer,
  })
  price: BigNumber;

  @Column({
    type: 'json',
    nullable: true,
  })
  price_data!: IPriceDto;

  @Column({
    default: 0n,
    type: 'numeric',
    transformer: BigNumberTransformer,
  })
  sell_price: BigNumber;

  @Column({
    type: 'json',
    nullable: true,
  })
  sell_price_data!: IPriceDto;

  @Index()
  @Column({
    default: 0n,
    type: 'numeric',
    transformer: BigNumberTransformer,
  })
  market_cap: BigNumber;

  @Column({
    type: 'json',
    nullable: true,
  })
  market_cap_data!: IPriceDto;

  @Column({
    default: 0n,
    type: 'numeric',
    transformer: BigNumberTransformer,
  })
  total_supply: BigNumber;

  // No longer written: the sync read a key the middleware never sends, so this
  // was always null. Kept so token responses keep the field.
  @Column({
    type: 'numeric',
    nullable: true,
    transformer: BigNumberTransformer,
  })
  circulating_supply: BigNumber | null;

  @Index()
  @Column({
    type: 'decimal',
    precision: 10,
    scale: 6,
    default: 0,
  })
  trending_score: number;

  @Column({
    type: 'timestamp',
    nullable: true,
  })
  trending_score_update_at: Date;

  @CreateDateColumn({
    type: 'timestamp',
    default: () => 'CURRENT_TIMESTAMP(6)',
  })
  public created_at: Date;

  /**
   * Token-gated rooms (plan §4.1).
   *
   * Immutable NIP-29 group id (= `sale_address` per D3); set once when the room
   * is requested. Index for room lookups by group id.
   */
  @Index()
  @Column({
    type: 'varchar',
    nullable: true,
  })
  nostr_group_id: string;

  /** True only after the relay ACKs the group create (set by later tasks). */
  @Column({
    default: false,
  })
  has_nostr_room: boolean;

  @Column({
    type: 'timestamptz',
    nullable: true,
  })
  nostr_room_created_at: Date;

  /**
   * `nostr_room_state` machine (plan §4.7):
   *   none → pending → created; pending → failed; failed → pending (retry, capped
   *   backoff); pending stale >24h w/o ACK → re-publish (stays pending); relay
   *   `"Group already exists"` for our own group → created; a group that can never
   *   be ours → blocked (until ops clears it); community deleted → deleted
   *   (TERMINAL, relay blocks recreate of a 9008-deleted id).
   * Transition enforcement is Task 09 — see
   * `@/token-gated-rooms/enums/nostr-room-state.enum`.
   */
  @Index('idx_token_nostr_room_state_pending', ['nostr_room_state'], {
    where: "nostr_room_state <> 'created'",
  })
  @Column({
    type: 'enum',
    enum: NOSTR_ROOM_STATES,
    default: 'none',
  })
  nostr_room_state: NostrRoomState;

  /**
   * The NIP-29 group id (= `sale_address`) once the room is CONFIRMED created on
   * the relay; NULL = no room yet, or a `blocked` one. The provisioning cron
   * selects `room_id IS NULL` minus `blocked`. Set on the `9007` ok ACK
   * (`RoomBackfillService.onPublishAck`), the same place `has_nostr_room`/
   * `nostr_room_created_at` are stamped. Indexed (partial, `WHERE room_id IS NULL`)
   * for the roomless-token selection.
   */
  @Index('idx_token_room_id_null', ['room_id'], {
    where: 'room_id IS NULL',
  })
  @Column({
    type: 'varchar',
    length: 64,
    nullable: true,
  })
  room_id: string;
}
