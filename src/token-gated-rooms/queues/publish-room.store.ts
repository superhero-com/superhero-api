import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Token } from '@/tokens/entities/token.entity';
import { CommunityRoom } from '../entities/community-room.entity';
import { RoomMembership } from '../entities/room-membership.entity';
import { isConfirmedRoom } from '../enums/nostr-room-state.enum';
import { groupIdFor } from '../nostr/group-id';
import { NIP29_KIND } from '../nostr/nip29';
import type { PublishNip29Job } from './publish-nip29.types';

export type PublishRoom = Pick<
  Token,
  | 'sale_address'
  | 'nostr_room_state'
  | 'nostr_group_id'
  | 'room_id'
  | 'nostr_room_created_at'
> & {
  deleted: boolean | null;
  policy_verified: boolean;
  symbol?: string;
  is_private?: boolean | null;
};

export type MemberChange = {
  pubkey: string;
  action: 'grant' | 'demote' | 'remove';
  role: 'member' | 'admin';
};

@Injectable()
export class PublishRoomStore {
  constructor(
    @InjectRepository(Token) private readonly tokens: Repository<Token>,
  ) {}

  load(
    saleAddress: string,
    {
      withMetadata = false,
      memberChange,
    }: { withMetadata?: boolean; memberChange?: MemberChange } = {},
  ): Promise<PublishRoom | undefined> {
    const query = this.tokens
      .createQueryBuilder('t')
      .leftJoin(CommunityRoom, 'c', 'c.sale_address = t.sale_address')
      .select('t.sale_address', 'sale_address')
      .addSelect('t.nostr_room_state', 'nostr_room_state')
      .addSelect('t.nostr_group_id', 'nostr_group_id')
      .addSelect('t.room_id', 'room_id')
      .addSelect('t.nostr_room_created_at', 'nostr_room_created_at')
      .addSelect('c.deleted', 'deleted')
      .addSelect('c.state_synced_at IS NOT NULL', 'policy_verified')
      .where('t.sale_address = :saleAddress', { saleAddress });
    if (withMetadata) {
      query
        .addSelect('t.symbol', 'symbol')
        .addSelect(
          'CASE WHEN c.state_synced_at IS NOT NULL THEN c.is_private END',
          'is_private',
        );
    }
    if (memberChange) {
      const { pubkey, action, role } = memberChange;
      if (action === 'grant') {
        query.andWhere('c.state_synced_at IS NOT NULL');
      }
      const membership = query
        .subQuery()
        .select('1')
        .from(RoomMembership, 'm')
        .where('m.sale_address = t.sale_address')
        .andWhere('m.member_pubkey = :pubkey');
      if (action === 'remove') {
        membership.andWhere(
          "(m.held_until_height IS NOT NULL OR m.eligible OR m.role = 'admin')",
        );
      } else {
        membership
          .andWhere('NOT COALESCE(c.muted ? m.member_address, false)')
          .andWhere("m.relay_state IN ('pending_add', 'added')")
          .andWhere('m.role = :role');
        if (role === 'member') {
          membership.andWhere('m.eligible');
        } else {
          membership.andWhere('c.moderators ? m.member_address');
        }
      }
      const exists =
        action === 'remove' || action === 'demote' ? 'NOT EXISTS' : 'EXISTS';
      query.andWhere(`${exists} ${membership.getQuery()}`, { pubkey, role });
    }
    return query.getRawOne<PublishRoom>();
  }
}

export function mayPublish(
  room: PublishRoom | undefined,
  job: PublishNip29Job,
): boolean {
  const { groupId, template, meta } = job;
  if (
    !room ||
    room.sale_address !== (meta?.saleAddress ?? groupId) ||
    groupId !== groupIdFor(room) ||
    (room.room_id && room.room_id !== groupId)
  ) {
    return false;
  }
  const targets = template.tags.filter(([name]) => name === 'h');
  if (targets.length !== 1 || targets[0][1] !== groupId) return false;

  if (template.kind === NIP29_KIND.DELETE_GROUP) {
    return room.deleted === true && isConfirmedRoom(room);
  }
  if (room.deleted) return false;
  switch (template.kind) {
    case NIP29_KIND.CREATE_GROUP:
      return room.nostr_room_state === 'pending' && room.room_id == null;
    case NIP29_KIND.EDIT_METADATA:
    case NIP29_KIND.REMOVE_USER:
      return isConfirmedRoom(room);
    case NIP29_KIND.PUT_USER:
      return room.policy_verified && isConfirmedRoom(room);
    case NIP29_KIND.SET_ROLES:
      return (
        isConfirmedRoom(room) &&
        (room.policy_verified ||
          !template.tags.some(
            ([name, , ...roles]) => name === 'p' && roles.includes('admin'),
          ))
      );
    default:
      return false;
  }
}
