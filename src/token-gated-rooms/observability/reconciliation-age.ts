import type { Repository } from 'typeorm';
import { Token } from '@/tokens/entities/token.entity';
import type { RoomMembership } from '../entities/room-membership.entity';

export interface ReconciliationAgeRow {
  oldest: Date | null;
  never: string;
  total: string;
}

export function reconciliationAgeQuery(
  memberships: Repository<RoomMembership>,
) {
  return (
    memberships
      .createQueryBuilder('m')
      // Only blocked rooms are excluded. Keep memberships with no token row.
      .leftJoin(
        Token,
        'blocked',
        "blocked.sale_address = m.sale_address AND blocked.nostr_room_state = 'blocked'",
      )
      .where('blocked.sale_address IS NULL')
      .select('MIN(m.last_reconciled_at)', 'oldest')
      .addSelect(
        'COUNT(*) FILTER (WHERE m.last_reconciled_at IS NULL)',
        'never',
      )
      .addSelect('COUNT(*)', 'total')
  );
}
