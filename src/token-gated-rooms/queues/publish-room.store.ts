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
> & { deleted: boolean | null; symbol?: string; is_private?: boolean | null };

@Injectable()
export class PublishRoomStore {
  constructor(
    @InjectRepository(Token) private readonly tokens: Repository<Token>,
  ) {}

  load(
    saleAddress: string,
    removalKey?: string,
    withMetadata = false,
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
      .where('t.sale_address = :saleAddress', { saleAddress });
    if (withMetadata) {
      query
        .addSelect('t.symbol', 'symbol')
        .addSelect('c.is_private', 'is_private');
    }
    if (removalKey) {
      // A reorg hold or relink can supersede a queued eviction.
      const retained = query
        .subQuery()
        .select('1')
        .from(RoomMembership, 'm')
        .where('m.sale_address = t.sale_address')
        .andWhere('m.member_pubkey = :removalKey')
        .andWhere(`(m.held_until_height IS NOT NULL OR
          (m.relay_state <> 'pending_remove' AND (m.eligible OR m.role = 'admin')))`);
      query.andWhere(`NOT EXISTS ${retained.getQuery()}`, { removalKey });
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
    case NIP29_KIND.PUT_USER:
    case NIP29_KIND.SET_ROLES:
    case NIP29_KIND.REMOVE_USER:
      return isConfirmedRoom(room);
    default:
      return false;
  }
}
