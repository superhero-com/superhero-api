import type { Repository } from 'typeorm';
import { Token } from '@/tokens/entities/token.entity';
import { CommunityRoom } from '../entities/community-room.entity';
import { RoomMembership } from '../entities/room-membership.entity';

export async function confirmMembership(
  memberships: Repository<RoomMembership>,
  row: RoomMembership,
  roomCreatedAt: Date | null,
): Promise<boolean> {
  // Serialize this write with invalidation. An ACK from an earlier group cannot grant access.
  const owned = memberships.manager
    .createQueryBuilder(Token, 't')
    .select('1')
    .leftJoin(CommunityRoom, 'c', 'c.sale_address = t.sale_address')
    .where('t.sale_address = :sale', { sale: row.sale_address })
    .andWhere(
      "(t.nostr_room_state = 'created' OR (t.nostr_room_state = 'none' AND t.room_id <> ''))",
    )
    .andWhere('t.nostr_room_created_at IS NOT DISTINCT FROM :createdAt', {
      createdAt: roomCreatedAt,
    })
    .andWhere('c.deleted IS NOT TRUE')
    .andWhere('c.state_synced_at IS NOT NULL')
    .andWhere('NOT COALESCE(c.muted ? :memberAddress, false)', {
      memberAddress: row.member_address,
    })
    .setLock('pessimistic_read', undefined, ['t']);
  const { affected } = await memberships
    .createQueryBuilder()
    .update()
    .set({ relay_state: 'added', last_published_at: new Date() })
    .where({
      id: row.id,
      member_pubkey: row.member_pubkey,
      relay_state: 'pending_add',
      eligible: row.eligible,
      role: row.role,
    })
    .andWhere(`EXISTS (${owned.getQuery()})`, owned.getParameters())
    .execute();
  return !!affected;
}
