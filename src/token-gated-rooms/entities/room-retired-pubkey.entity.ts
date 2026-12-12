import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * A nostr key a room member stopped using (relink or unlink). It may still be in
 * the room's relay roster, and no `room_membership` row points at it any more.
 */
@Entity({ name: 'room_retired_pubkey' })
export class RoomRetiredPubkey {
  @PrimaryColumn({ primaryKeyConstraintName: 'PK_room_retired_pubkey' })
  sale_address: string;

  @PrimaryColumn({ primaryKeyConstraintName: 'PK_room_retired_pubkey' })
  pubkey: string;

  @Column()
  member_address: string;

  /** Bumped on each re-retirement, so a delete only removes the version it checked. */
  @Column({ type: 'int', default: 1 })
  retire_count: number;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  retired_at: Date;
}
