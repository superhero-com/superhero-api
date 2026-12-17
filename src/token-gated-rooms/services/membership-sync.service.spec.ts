jest.mock('./confirm-membership', () => ({ confirmMembership: jest.fn() }));
import { confirmMembership } from './confirm-membership';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Repository } from 'typeorm';
import { Queue } from 'bull';
import {
  MEMBERSHIP_SYNC_SCAN_JOB,
  MembershipSyncService,
} from './membership-sync.service';
import { isConfirmedRoom } from '../enums/nostr-room-state.enum';
import { CommunityRoom } from '../entities/community-room.entity';
import { RoomMembership } from '../entities/room-membership.entity';
import { Token } from '@/tokens/entities/token.entity';
import { RoomAdminsService } from './room-admins.service';
import { NIP29_KIND } from '../nostr/nip29';
import type { RelayWriter } from '../nostr/relay-writer.contract';
import {
  TGR_MEMBERSHIP_CHANGED,
  type TgrMembershipChangedPayload,
} from '../events';

const SALE = 'ct_sale';
const GROUP = SALE;
const PUBKEY = 'a'.repeat(64);
const BOT = 'f'.repeat(64);

function makeRoom(over: Partial<CommunityRoom> = {}): CommunityRoom {
  return {
    sale_address: SALE,
    token_address: 'ct_token',
    symbol: 'TGR',
    owner_address: 'ak_owner',
    is_private: false,
    min_token_threshold: undefined as any,
    moderators: [],
    muted: [],
    is_community: true,
    state_synced_at: new Date(),
    created_height: 1,
    deleted: false,
    ...over,
  } as CommunityRoom;
}

function makeMembership(over: Partial<RoomMembership> = {}): RoomMembership {
  return {
    id: 1,
    sale_address: SALE,
    member_address: 'ak_member',
    member_pubkey: PUBKEY,
    role: 'member',
    eligible: true,
    relay_state: 'pending_add',
    access_state: 'none',
    access_changed_at: null as any,
    pending_revoke_since: null as any,
    pending_revoke_reason: null as any,
    held_until_height: null as any,
    last_published_at: null as any,
    last_reconciled_at: null as any,
    updated_at: new Date(),
    ...over,
  } as RoomMembership;
}

function makeToken(over: Partial<Token> = {}): Token {
  return {
    sale_address: SALE,
    nostr_group_id: null,
    nostr_room_state: 'created',
    ...over,
  } as unknown as Token;
}

interface Harness {
  relay: { isHealthy: jest.Mock };
  service: MembershipSyncService;
  membershipRepo: jest.Mocked<Repository<RoomMembership>>;
  communityRoomRepo: jest.Mocked<Repository<CommunityRoom>>;
  tokenRepo: jest.Mocked<Repository<Token>>;
  queue: { add: jest.Mock };
  roomAdmins: { isConfiguredAdmin: jest.Mock };
  emitter: EventEmitter2;
  emitted: TgrMembershipChangedPayload[];
  membershipAccess: { recordAccessTransition: jest.Mock };
  scheduler: {
    addInterval: jest.Mock;
    deleteInterval: jest.Mock;
    doesExist: jest.Mock;
  };
}

function setup(
  opts: {
    room?: CommunityRoom | null;
    token?: Token | null;
    membership?: RoomMembership | null;
    isConfiguredAdmin?: boolean;
    /**
     * When true, the injected tgrConfig carries a relay url + bot nsec, so
     * `isRelayConfigured(this.config)` is true and the relay-actuator duties
     * (the periodic membership-sync scan interval) self-enable. Left false
     * (default) the config has no relay credentials → the service stays dormant.
     */
    relayConfigured?: boolean;
    /** Whether some row of the room still uses the retired key. */
    pubkeyInUse?: boolean;
  } = {},
): Harness {
  const queue = { add: jest.fn().mockResolvedValue(undefined) };
  const membershipRepo = {
    findOne: jest.fn().mockResolvedValue(opts.membership ?? null),
    find: jest.fn().mockResolvedValue([]),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    exists: jest.fn().mockResolvedValue(opts.pubkeyInUse ?? false),
    createQueryBuilder: jest.fn(),
  } as unknown as jest.Mocked<Repository<RoomMembership>>;
  const communityRoomRepo = {
    findOne: jest.fn().mockResolvedValue(opts.room ?? null),
  } as unknown as jest.Mocked<Repository<CommunityRoom>>;
  const tokenRepo = {
    findOne: jest.fn().mockResolvedValue(opts.token ?? makeToken()),
  } as unknown as jest.Mocked<Repository<Token>>;
  const roomAdmins = {
    isConfiguredAdmin: jest
      .fn()
      .mockReturnValue(opts.isConfiguredAdmin ?? false),
  };
  const emitter = new EventEmitter2();
  const emitted: TgrMembershipChangedPayload[] = [];
  emitter.on(TGR_MEMBERSHIP_CHANGED, (p: TgrMembershipChangedPayload) =>
    emitted.push(p),
  );
  const scheduler = {
    addInterval: jest.fn(),
    deleteInterval: jest.fn(),
    doesExist: jest.fn().mockReturnValue(false),
  };

  const membershipAccess = {
    recordAccessTransition: jest.fn().mockResolvedValue(undefined),
  };
  const relay = { pubkey: BOT, isHealthy: jest.fn().mockReturnValue(true) };

  const service = new MembershipSyncService(
    membershipRepo,
    communityRoomRepo,
    tokenRepo,
    queue as unknown as Queue,
    roomAdmins as unknown as RoomAdminsService,
    emitter,
    scheduler as unknown as SchedulerRegistry,
    {
      // Relay creds gate the relay-actuator duties via `isRelayConfigured`
      // (worker mode removed — see deworker-plan.md). Set only when the test
      // wants the membership-sync scan interval to self-enable.
      nostrRelayUrl: opts.relayConfigured ? 'ws://relay' : undefined,
      nostrBotNsec: opts.relayConfigured ? 'nsec1abc' : undefined,
      publishMaxRetries: 5,
      reconcileBatchSize: 500,
      reconcileIntervalSec: 600,
    } as any,
    relay as unknown as RelayWriter,
    membershipAccess as any, // access-transition ledger (sole push emitter)
  );

  return {
    relay,
    service,
    membershipRepo,
    communityRoomRepo,
    tokenRepo,
    queue,
    roomAdmins,
    emitter,
    emitted,
    membershipAccess,
    scheduler,
  };
}

/** Build a chainable query-builder mock returning `pages` in sequence. */
function queryBuilderReturning(pages: RoomMembership[][]) {
  let call = 0;
  const qb: any = {
    where: jest.fn(() => qb),
    andWhere: jest.fn(() => qb),
    orderBy: jest.fn(() => qb),
    limit: jest.fn(() => qb),
    getMany: jest.fn(async () => pages[call++] ?? []),
  };
  return qb;
}

describe('MembershipSyncService — desired→publish mapping', () => {
  it('pending_add (+pubkey, not muted, not deleted) → one 9000 putUser with correct group/p tag', async () => {
    const row = makeMembership({ relay_state: 'pending_add', role: 'member' });
    const h = setup({ room: makeRoom(), membership: row });

    const enqueued = await h.service.publishForRow(row);

    expect(enqueued).toBe(true);
    expect(h.queue.add).toHaveBeenCalledTimes(1);
    const job = h.queue.add.mock.calls[0][0];
    expect(job.template.kind).toBe(NIP29_KIND.PUT_USER);
    expect(job.groupId).toBe(GROUP);
    expect(job.template.tags[0]).toEqual(['h', GROUP]);
    expect(job.template.tags[1]).toEqual(['p', PUBKEY]); // plain member add
  });

  it('pending_add with admin role → 9000 ["p", pubkey, "admin"]', async () => {
    const row = makeMembership({ relay_state: 'pending_add', role: 'admin' });
    const h = setup({ room: makeRoom(), membership: row });

    await h.service.publishForRow(row);

    const job = h.queue.add.mock.calls[0][0];
    expect(job.template.kind).toBe(NIP29_KIND.PUT_USER);
    expect(job.template.tags[1]).toEqual(['p', PUBKEY, 'admin']);
  });

  it('pending_remove (+pubkey, not configured admin) → one 9001 removeUser', async () => {
    const row = makeMembership({ relay_state: 'pending_remove' });
    const h = setup({ room: makeRoom(), membership: row });

    const enqueued = await h.service.publishForRow(row);

    expect(enqueued).toBe(true);
    const job = h.queue.add.mock.calls[0][0];
    expect(job.template.kind).toBe(NIP29_KIND.REMOVE_USER);
    expect(job.groupId).toBe(GROUP);
    expect(job.template.tags[1]).toEqual(['p', PUBKEY]);
  });
});

describe('MembershipSyncService — skip unlinked (§6.6)', () => {
  it('pending_add with member_pubkey=null → no enqueue, no event, stays pending_add', async () => {
    const row = makeMembership({
      relay_state: 'pending_add',
      member_pubkey: null as any,
    });
    const h = setup({ room: makeRoom(), membership: row });

    const enqueued = await h.service.publishForRow(row);

    expect(enqueued).toBe(false);
    expect(h.queue.add).not.toHaveBeenCalled();
    expect(h.membershipRepo.update).not.toHaveBeenCalled();
    expect(h.emitted).toHaveLength(0);
  });
});

describe('MembershipSyncService — mute (§5.1, never re-add)', () => {
  it('stale pending_add for a muted member enqueues NO 9000', async () => {
    const row = makeMembership({ relay_state: 'pending_add' });
    const h = setup({
      room: makeRoom({ muted: ['ak_member'] }),
      membership: row,
    });

    const enqueued = await h.service.publishForRow(row);

    expect(enqueued).toBe(false);
    expect(h.queue.add).not.toHaveBeenCalled();
  });

  it('muted member desired-removed → 9001 still enqueues', async () => {
    const row = makeMembership({ relay_state: 'pending_remove' });
    const h = setup({
      room: makeRoom({ muted: ['ak_member'] }),
      membership: row,
    });

    const enqueued = await h.service.publishForRow(row);

    expect(enqueued).toBe(true);
    expect(h.queue.add.mock.calls[0][0].template.kind).toBe(
      NIP29_KIND.REMOVE_USER,
    );
  });
});

describe('MembershipSyncService — admin exemption (§6.7)', () => {
  it('pending_remove whose pubkey isConfiguredAdmin → no 9001 enqueued', async () => {
    const row = makeMembership({ relay_state: 'pending_remove' });
    const h = setup({
      room: makeRoom(),
      membership: row,
      isConfiguredAdmin: true,
    });

    const enqueued = await h.service.publishForRow(row);

    expect(enqueued).toBe(false);
    expect(h.roomAdmins.isConfiguredAdmin).toHaveBeenCalledWith(PUBKEY);
    expect(h.queue.add).not.toHaveBeenCalled();
  });
});

describe('MembershipSyncService — role transitions (§6.7)', () => {
  it('member → admin promotion → 9006 setRoles(["admin"])', async () => {
    const row = makeMembership({ relay_state: 'added', role: 'admin' });
    const h = setup({ room: makeRoom(), membership: row });

    const enqueued = await h.service.publishRoleChange(SALE, 'ak_member');

    expect(enqueued).toBe(true);
    const job = h.queue.add.mock.calls[0][0];
    expect(job.template.kind).toBe(NIP29_KIND.SET_ROLES);
    expect(job.template.tags[1]).toEqual(['p', PUBKEY, 'admin']);
  });

  it('admin → member demotion → 9006 setRoles(["member"]), never a 9000 downgrade', async () => {
    const row = makeMembership({ relay_state: 'added', role: 'member' });
    const h = setup({ room: makeRoom(), membership: row });

    const enqueued = await h.service.publishRoleChange(SALE, 'ak_member');

    expect(enqueued).toBe(true);
    const job = h.queue.add.mock.calls[0][0];
    expect(job.template.kind).toBe(NIP29_KIND.SET_ROLES);
    expect(job.template.kind).not.toBe(NIP29_KIND.PUT_USER);
    expect(job.template.tags[1]).toEqual(['p', PUBKEY, 'member']);
  });

  it('demotion of a configured admin is refused (last-admin guard)', async () => {
    const row = makeMembership({ relay_state: 'added', role: 'member' });
    const h = setup({
      room: makeRoom(),
      membership: row,
      isConfiguredAdmin: true,
    });

    const enqueued = await h.service.publishRoleChange(SALE, 'ak_member');

    expect(enqueued).toBe(false);
    expect(h.queue.add).not.toHaveBeenCalled();
  });

  it('role change for a not-yet-added member is a no-op', async () => {
    const row = makeMembership({ relay_state: 'pending_add', role: 'admin' });
    const h = setup({ room: makeRoom(), membership: row });

    const enqueued = await h.service.publishRoleChange(SALE, 'ak_member');

    expect(enqueued).toBe(false);
    expect(h.queue.add).not.toHaveBeenCalled();
  });
});

describe('MembershipSyncService — ACK-driven relay_state flips (§6.3)', () => {
  it('9000 ACK → relay_state="added" + last_published_at + emits added', async () => {
    const row = makeMembership({ relay_state: 'pending_add' });
    const h = setup({ membership: row });
    jest.mocked(confirmMembership).mockResolvedValueOnce(true);

    await h.service.onPublishAck({
      saleAddress: SALE,
      pubkey: PUBKEY,
      kind: NIP29_KIND.PUT_USER,
      ok: true,
    });

    expect(confirmMembership).toHaveBeenCalledWith(h.membershipRepo, row, null);
    // The push is emitted by the access-transition ledger, not applyAck directly.
    expect(h.membershipAccess.recordAccessTransition).toHaveBeenCalledWith(
      row,
      true,
      'access_gained',
    );
  });

  it('does not grant access when a late add ACK loses its ownership check', async () => {
    const row = makeMembership();
    const h = setup({ membership: row });
    jest.mocked(confirmMembership).mockResolvedValueOnce(false);
    await h.service.onPublishAck({
      saleAddress: SALE,
      pubkey: PUBKEY,
      kind: 9000,
      ok: true,
    });
    expect(h.membershipAccess.recordAccessTransition).not.toHaveBeenCalled();
  });

  it('9001 ACK → relay_state="removed" + emits removed', async () => {
    const row = makeMembership({ relay_state: 'pending_remove' });
    const h = setup({ membership: row });

    await h.service.onPublishAck({
      saleAddress: SALE,
      pubkey: PUBKEY,
      kind: NIP29_KIND.REMOVE_USER,
      ok: true,
    });

    expect(h.membershipRepo.update).toHaveBeenCalledWith(
      {
        id: row.id,
        member_pubkey: PUBKEY,
        eligible: row.eligible,
        role: row.role,
        relay_state: row.relay_state,
      },
      expect.objectContaining({ relay_state: 'removed' }),
    );
    // Access loss folds into the ledger (which arms the debounced revoke).
    expect(h.membershipAccess.recordAccessTransition).toHaveBeenCalledWith(
      row,
      false,
      'eligibility_lost',
    );
  });

  it('re-observed 9000 ACK on an already-added row is a no-op (no write, no event)', async () => {
    const row = makeMembership({ relay_state: 'added' });
    const h = setup({ membership: row });

    await h.service.onPublishAck({
      saleAddress: SALE,
      pubkey: PUBKEY,
      kind: NIP29_KIND.PUT_USER,
      ok: true,
    });

    expect(h.membershipRepo.update).not.toHaveBeenCalled();
    expect(h.emitted).toHaveLength(0);
    expect(h.membershipAccess.recordAccessTransition).not.toHaveBeenCalled();
  });

  it('re-observed 9001 ACK on an already-removed row is a no-op', async () => {
    const row = makeMembership({ relay_state: 'removed' });
    const h = setup({ membership: row });

    await h.service.onPublishAck({
      saleAddress: SALE,
      pubkey: PUBKEY,
      kind: NIP29_KIND.REMOVE_USER,
      ok: true,
    });

    expect(h.membershipRepo.update).not.toHaveBeenCalled();
    expect(h.emitted).toHaveLength(0);
    expect(h.membershipAccess.recordAccessTransition).not.toHaveBeenCalled();
  });

  it('failed ACK (ok=false) leaves pending state untouched', async () => {
    const row = makeMembership({ relay_state: 'pending_add' });
    const h = setup({ membership: row });

    await h.service.onPublishAck({
      saleAddress: SALE,
      pubkey: PUBKEY,
      kind: NIP29_KIND.PUT_USER,
      ok: false,
    });

    expect(h.membershipRepo.findOne).not.toHaveBeenCalled();
    expect(h.membershipRepo.update).not.toHaveBeenCalled();
    expect(h.emitted).toHaveLength(0);
  });

  it('group-level ACK (no pubkey) is ignored (Task 09 concern)', async () => {
    const h = setup();
    await h.service.onPublishAck({
      saleAddress: SALE,
      kind: NIP29_KIND.CREATE_GROUP,
      ok: true,
    });
    expect(h.membershipRepo.findOne).not.toHaveBeenCalled();
    expect(h.membershipRepo.update).not.toHaveBeenCalled();
  });
});

describe('MembershipSyncService — retired keys', () => {
  const OLD = 'c'.repeat(64);
  const retired = (pubkey: string) => ({
    saleAddress: SALE,
    memberAddress: 'ak_member',
    pubkey,
  });
  const jobs = (h: Harness) =>
    h.queue.add.mock.calls.map(([job]) => [
      job.template.kind,
      job.template.tags,
    ]);

  it('a retired key no row uses → one 9001 for that key', async () => {
    const h = setup({ room: makeRoom(), relayConfigured: true });

    await h.service.onPubkeyRetired(retired(OLD));

    expect(h.membershipRepo.exists).toHaveBeenCalledWith({
      where: { sale_address: SALE, member_pubkey: OLD },
    });
    expect(h.queue.add).toHaveBeenCalledTimes(1);
    const job = h.queue.add.mock.calls[0][0];
    expect(job.template.kind).toBe(NIP29_KIND.REMOVE_USER);
    expect(job.template.tags).toEqual([
      ['h', GROUP],
      ['p', OLD],
    ]);
    expect(job.meta.reason).toBe('membership:retired-key');
  });

  it('does nothing when no relay is configured', async () => {
    const h = setup({ room: makeRoom(), relayConfigured: false });

    await h.service.onPubkeyRetired(retired(OLD));

    expect(h.queue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['a row of the room still uses the key', { pubkeyInUse: true }, OLD],
    ['the key is the bot key', {}, BOT],
    ['the key is a configured admin', { isConfiguredAdmin: true }, OLD],
    ['the room is deleted', { room: makeRoom({ deleted: true }) }, OLD],
    [
      'the group is not created yet',
      { token: makeToken({ nostr_room_state: 'none' }) },
      OLD,
    ],
  ])('no 9001 when %s', async (_case, opts, pubkey) => {
    const h = setup({ room: makeRoom(), ...opts });

    expect(await h.service.removeRetiredPubkey(SALE, pubkey)).toBe(false);
    expect(h.queue.add).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an eligible member',
      {},
      [
        ['h', GROUP],
        ['p', PUBKEY],
      ],
    ],
    [
      'a moderator below the threshold',
      { eligible: false, role: 'admin' as const },
      [
        ['h', GROUP],
        ['p', PUBKEY, 'admin'],
      ],
    ],
  ])(
    'seats the current key of %s that stays added',
    async (_who, over, putTags) => {
      const row = makeMembership({ relay_state: 'added', ...over });
      const h = setup({
        room: makeRoom(),
        membership: row,
        relayConfigured: true,
      });

      await h.service.onPubkeyRetired(retired(OLD));

      expect(h.membershipRepo.findOne).toHaveBeenCalledWith({
        where: { sale_address: SALE, member_address: 'ak_member' },
      });
      expect(jobs(h)).toEqual([
        [
          NIP29_KIND.REMOVE_USER,
          [
            ['h', GROUP],
            ['p', OLD],
          ],
        ],
        [NIP29_KIND.PUT_USER, putTags],
      ]);
      // Still `added`: the 9000 ACK must not count as newly gained access.
      expect(h.membershipRepo.update).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['is pending_add', { relay_state: 'pending_add' as const }, makeRoom()],
    ['is unlinked', { member_pubkey: null as any }, makeRoom()],
    ['is ineligible', { eligible: false }, makeRoom()],
    [
      'is a muted moderator',
      { eligible: false, role: 'admin' as const },
      makeRoom({ muted: ['ak_member'] }),
    ],
  ])(
    'does not re-add the current key when the row %s',
    async (_case, over, room) => {
      const row = makeMembership({ relay_state: 'added', ...over });
      const h = setup({ room, membership: row, relayConfigured: true });

      await h.service.onPubkeyRetired(retired(OLD));

      expect(jobs(h)).toEqual([
        [
          NIP29_KIND.REMOVE_USER,
          [
            ['h', GROUP],
            ['p', OLD],
          ],
        ],
      ]);
    },
  );

  it.each([
    ['the bot key', BOT],
    ['a configured admin', OLD],
  ])(
    'still seats the current key when the retired key is %s',
    async (_case, oldKey) => {
      const row = makeMembership({ relay_state: 'added' });
      const h = setup({
        room: makeRoom(),
        membership: row,
        relayConfigured: true,
      });
      h.roomAdmins.isConfiguredAdmin.mockImplementation((key) => key === OLD);

      await h.service.onPubkeyRetired(retired(oldKey));

      expect(jobs(h)).toEqual([
        [
          NIP29_KIND.PUT_USER,
          [
            ['h', GROUP],
            ['p', PUBKEY],
          ],
        ],
      ]);
    },
  );
});

describe('MembershipSyncService — stale 9001 ACK on a row that keeps its seat', () => {
  const staleRemoveAck = (h: Harness) =>
    h.service.onPublishAck({
      saleAddress: SALE,
      pubkey: PUBKEY,
      kind: NIP29_KIND.REMOVE_USER,
      ok: true,
    });

  it.each([
    ['eligible added', { relay_state: 'added' as const }],
    ['eligible pending_add', { relay_state: 'pending_add' as const }],
    [
      'below-threshold moderator added',
      {
        eligible: false,
        role: 'admin' as const,
        relay_state: 'added' as const,
      },
    ],
  ])(
    '%s row → stays published: back to pending_add + a 9000, no access loss',
    async (_case, over) => {
      const row = makeMembership(over);
      const h = setup({ room: makeRoom(), membership: row });

      await staleRemoveAck(h);

      expect(h.membershipRepo.update).toHaveBeenCalledTimes(1);
      expect(h.membershipRepo.update).toHaveBeenCalledWith(
        {
          id: row.id,
          member_pubkey: PUBKEY,
          eligible: row.eligible,
          role: row.role,
          relay_state: row.relay_state,
        },
        { relay_state: 'pending_add' },
      );
      expect(h.queue.add).toHaveBeenCalledTimes(1);
      expect(h.queue.add.mock.calls[0][0].template.kind).toBe(
        NIP29_KIND.PUT_USER,
      );
      expect(h.membershipAccess.recordAccessTransition).not.toHaveBeenCalled();
    },
  );

  it('row changed since the read (sale or relink won) → no 9000, no removal', async () => {
    const row = makeMembership({ relay_state: 'added' });
    const h = setup({ room: makeRoom(), membership: row });
    h.membershipRepo.update.mockResolvedValueOnce({ affected: 0 } as any);
    h.membershipRepo.findOne = jest
      .fn()
      .mockResolvedValueOnce(row)
      .mockResolvedValueOnce({ ...row, member_pubkey: 'b'.repeat(64) });

    await staleRemoveAck(h);

    expect(h.membershipRepo.update).toHaveBeenCalledTimes(1);
    expect(h.queue.add).not.toHaveBeenCalled();
    expect(h.membershipAccess.recordAccessTransition).not.toHaveBeenCalled();
  });

  it('ineligible added row (reconcile / reorg-flush removal) → removed as before', async () => {
    const row = makeMembership({ eligible: false, relay_state: 'added' });
    const h = setup({ membership: row });

    await h.service.onPublishAck({
      saleAddress: SALE,
      pubkey: PUBKEY,
      kind: NIP29_KIND.REMOVE_USER,
      ok: true,
    });

    expect(h.membershipRepo.update).toHaveBeenCalledWith(
      {
        id: row.id,
        member_pubkey: PUBKEY,
        eligible: row.eligible,
        role: row.role,
        relay_state: row.relay_state,
      },
      expect.objectContaining({ relay_state: 'removed' }),
    );
    expect(h.queue.add).not.toHaveBeenCalled();
    expect(h.membershipAccess.recordAccessTransition).toHaveBeenCalledWith(
      row,
      false,
      'eligibility_lost',
    );
  });
});

describe('MembershipSyncService — community deletion → 9008 (§4.7, terminal)', () => {
  it('deleted room → exactly one 9008 deleteGroup, no per-member 9001, all rows removed', async () => {
    const rowA = makeMembership({ id: 1, relay_state: 'added' });
    const rowB = makeMembership({
      id: 2,
      member_address: 'ak_other',
      relay_state: 'pending_add',
    });
    const h = setup({ room: makeRoom({ deleted: true }) });
    h.membershipRepo.find = jest.fn().mockResolvedValue([rowA, rowB]);

    await h.service.onCommunityUpserted({ saleAddress: SALE });

    // exactly one 9008, no 9001/9000
    expect(h.queue.add).toHaveBeenCalledTimes(1);
    const job = h.queue.add.mock.calls[0][0];
    expect(job.template.kind).toBe(NIP29_KIND.DELETE_GROUP);
    expect(job.template.tags).toEqual([['h', GROUP]]);

    // both rows set terminal removed
    expect(h.membershipRepo.update).toHaveBeenCalledWith(
      { id: 1 },
      expect.objectContaining({ relay_state: 'removed' }),
    );
    expect(h.membershipRepo.update).toHaveBeenCalledWith(
      { id: 2 },
      expect.objectContaining({ relay_state: 'removed' }),
    );
    // Both rows fold into the access ledger as a room_deleted access loss.
    expect(h.membershipAccess.recordAccessTransition).toHaveBeenCalledWith(
      rowA,
      false,
      'room_deleted',
    );
    expect(h.membershipAccess.recordAccessTransition).toHaveBeenCalledWith(
      rowB,
      false,
      'room_deleted',
    );
  });

  it.each(['blocked', 'pending', 'failed'] as const)(
    'skips 9008 in a %s room',
    async (state) => {
      const h = setup({
        room: makeRoom({ deleted: true }),
        token: makeToken({ nostr_room_state: state }),
      });
      await h.service.onCommunityUpserted({ saleAddress: SALE });
      expect(h.queue.add).not.toHaveBeenCalled();
    },
  );

  it('non-deleted community upsert → no delete-group enqueued', async () => {
    const h = setup({ room: makeRoom({ deleted: false }) });
    await h.service.onCommunityUpserted({ saleAddress: SALE });
    expect(h.queue.add).not.toHaveBeenCalled();
  });

  it('publishForRow on a deleted room never (re)publishes members', async () => {
    const row = makeMembership({ relay_state: 'pending_add' });
    const h = setup({ room: makeRoom({ deleted: true }), membership: row });

    const enqueued = await h.service.publishForRow(row);

    expect(enqueued).toBe(false);
    expect(h.queue.add).not.toHaveBeenCalled();
  });
});

describe('MembershipSyncService — idempotency (Req 10)', () => {
  it('re-delivered unchanged tgr.eligibility.changed for an added row enqueues + emits nothing', async () => {
    const row = makeMembership({ relay_state: 'added' });
    const h = setup({ room: makeRoom(), membership: row });

    await h.service.onEligibilityChanged({
      saleAddress: SALE,
      memberAddress: 'ak_member',
      eligible: true,
    });

    expect(h.queue.add).not.toHaveBeenCalled();
    expect(h.membershipRepo.update).not.toHaveBeenCalled();
    expect(h.emitted).toHaveLength(0);
  });

  it('onEligibilityChanged with no row → no-op', async () => {
    const h = setup({ membership: null });
    await h.service.onEligibilityChanged({
      saleAddress: SALE,
      memberAddress: 'ak_member',
      eligible: true,
    });
    expect(h.queue.add).not.toHaveBeenCalled();
  });
});

describe('MembershipSyncService — scan predicate + idempotency', () => {
  it('does not lose a readiness event while an interrupted membership scan is unwinding', async () => {
    const h = setup({
      room: makeRoom(),
      token: makeToken(),
      relayConfigured: true,
    });
    const rows = [makeMembership({ relay_state: 'pending_remove' })];
    h.relay.isHealthy.mockReturnValue(false);
    await h.service.scanAndPublishPending();
    let finish: (batch: RoomMembership[]) => void;
    const query = queryBuilderReturning([]);
    query.getMany.mockImplementationOnce(
      () =>
        new Promise<RoomMembership[]>((resolve) => {
          finish = resolve;
        }),
    );
    h.membershipRepo.createQueryBuilder
      .mockReturnValueOnce(query)
      .mockReturnValueOnce(queryBuilderReturning([rows]));
    h.relay.isHealthy.mockReturnValue(true);
    const catchUp = h.service.onRelayReady();
    h.relay.isHealthy.mockReturnValue(false);
    finish(rows);
    queueMicrotask(() => {
      h.relay.isHealthy.mockReturnValue(true);
      void h.service.onRelayReady();
    });
    await catchUp;
    expect(h.membershipRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
    expect(h.queue.add).toHaveBeenCalledTimes(1);
    expect(h.queue.add.mock.calls[0][0].template.kind).toBe(9001);
  });

  it('catches up pending additions and removals once after verified recovery', async () => {
    const rows = [
      makeMembership({ id: 1, relay_state: 'pending_add' }),
      makeMembership({ id: 2, relay_state: 'pending_remove' }),
    ];
    const h = setup({
      room: makeRoom(),
      token: makeToken(),
      relayConfigured: true,
    });
    h.membershipRepo.createQueryBuilder.mockImplementation(() =>
      queryBuilderReturning([rows]),
    );
    await h.service.onRelayReady();
    expect(h.queue.add).not.toHaveBeenCalled();
    h.relay.isHealthy.mockReturnValue(false);
    await h.service.scanAndPublishPending();

    h.relay.isHealthy.mockReturnValue(true);
    await Promise.all([h.service.onRelayReady(), h.service.onRelayReady()]);
    await h.service.onRelayReady();
    expect(h.queue.add.mock.calls.map(([job]) => job.template.kind)).toEqual([
      9000, 9001,
    ]);
    expect(h.membershipRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    expect(h.membershipRepo.update).not.toHaveBeenCalled();
  });

  it('stops between members on health loss, leaving remaining removals pending', async () => {
    const rows = [
      makeMembership({ id: 1, relay_state: 'pending_add' }),
      makeMembership({ id: 2, relay_state: 'pending_remove' }),
    ];
    const h = setup({
      room: makeRoom(),
      token: makeToken(),
      relayConfigured: true,
    });
    h.membershipRepo.createQueryBuilder
      .mockReturnValueOnce(queryBuilderReturning([rows]))
      .mockReturnValueOnce(queryBuilderReturning([[rows[1]]]));
    h.queue.add.mockImplementationOnce(async () => {
      h.relay.isHealthy.mockReturnValue(false);
    });
    expect(await h.service.scanAndPublishPending()).toBe(1);
    expect(h.queue.add).toHaveBeenCalledTimes(1);
    expect(rows[1].relay_state).toBe('pending_remove');

    h.relay.isHealthy.mockReturnValue(true);
    await h.service.onRelayReady();
    expect(h.queue.add.mock.calls.map(([job]) => job.template.kind)).toEqual([
      9000, 9001,
    ]);
  });

  it('retains event-driven add/remove/add ordering while maintenance is paused', async () => {
    const row = makeMembership();
    const h = setup({ room: makeRoom(), membership: row });
    h.relay.isHealthy.mockReturnValue(false);
    for (const state of [
      'pending_add',
      'pending_remove',
      'pending_add',
    ] as const) {
      row.relay_state = state;
      await h.service.onEligibilityChanged({
        saleAddress: SALE,
        memberAddress: row.member_address,
        eligible: state === 'pending_add',
      });
    }
    expect(h.queue.add.mock.calls.map(([job]) => job.template.kind)).toEqual([
      9000, 9001, 9000,
    ]);
    expect(
      h.queue.add.mock.calls.every(
        ([, options]) => options.jobId === undefined,
      ),
    ).toBe(true);
  });

  it('does not restart deferred membership scans after shutdown', async () => {
    const h = setup({ relayConfigured: true });
    h.relay.isHealthy.mockReturnValue(false);
    await h.service.scanAndPublishPending();
    h.service.onApplicationShutdown();
    h.relay.isHealthy.mockReturnValue(true);
    await h.service.onRelayReady();
    expect(h.membershipRepo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('does not accumulate pending additions or removals across a day of unhealthy scans', async () => {
    const rows = [
      makeMembership({ id: 1, relay_state: 'pending_add' }),
      makeMembership({ id: 2, relay_state: 'pending_remove' }),
    ];
    const h = setup({ room: makeRoom(), token: makeToken() });
    h.relay.isHealthy.mockReturnValue(false);
    h.membershipRepo.createQueryBuilder = jest
      .fn()
      .mockImplementation(() => queryBuilderReturning([rows]));

    for (let tick = 0; tick < 144; tick++) {
      await h.service.scanAndPublishPending();
    }

    expect(h.queue.add).not.toHaveBeenCalled();
    expect(h.membershipRepo.createQueryBuilder).not.toHaveBeenCalled();
    expect(h.membershipRepo.update).not.toHaveBeenCalled();
    expect(rows.map((row) => row.relay_state)).toEqual([
      'pending_add',
      'pending_remove',
    ]);
  });

  it('scan selects only created rooms; pending_add(+pubkey)→9000, pending_remove→9001', async () => {
    const add = makeMembership({ id: 1, relay_state: 'pending_add' });
    const remove = makeMembership({
      id: 2,
      member_address: 'ak_other',
      member_pubkey: 'b'.repeat(64),
      relay_state: 'pending_remove',
    });
    const h = setup({ room: makeRoom(), token: makeToken() });
    h.membershipRepo.createQueryBuilder = jest
      .fn()
      .mockReturnValue(queryBuilderReturning([[add, remove]]));

    const published = await h.service.scanAndPublishPending();

    expect(published).toBe(2);
    const kinds = h.queue.add.mock.calls.map((c) => c[0].template.kind);
    expect(kinds).toEqual([NIP29_KIND.PUT_USER, NIP29_KIND.REMOVE_USER]);
  });

  it('scan skips rooms whose token nostr_room_state != created', async () => {
    const add = makeMembership({ id: 1, relay_state: 'pending_add' });
    const h = setup({
      room: makeRoom(),
      token: makeToken({ nostr_room_state: 'pending' } as any),
    });
    h.membershipRepo.createQueryBuilder = jest
      .fn()
      .mockReturnValue(queryBuilderReturning([[add]]));

    const published = await h.service.scanAndPublishPending();

    expect(published).toBe(0);
    expect(h.queue.add).not.toHaveBeenCalled();
  });

  it('scan: a burst of N pending_add rows produces ≤ N publishes (no duplicate adds)', async () => {
    const rows = Array.from({ length: 5 }, (_, i) =>
      makeMembership({
        id: i + 1,
        member_address: `ak_${i}`,
        member_pubkey: `${i}`.repeat(64),
        relay_state: 'pending_add',
      }),
    );
    const h = setup({ room: makeRoom(), token: makeToken() });
    h.membershipRepo.createQueryBuilder = jest
      .fn()
      .mockReturnValue(queryBuilderReturning([rows]));

    const published = await h.service.scanAndPublishPending();

    expect(published).toBe(5);
    expect(h.queue.add).toHaveBeenCalledTimes(5);
  });
});

describe('MembershipSyncService — rooms whose group is not ours yet', () => {
  it('holds a pending_add until tgr.room.created, then publishes it', async () => {
    const row = makeMembership({ relay_state: 'pending_add' });
    const h = setup({
      room: makeRoom(),
      token: makeToken({ nostr_room_state: 'pending', room_id: null }),
    });

    expect(await h.service.publishForRow(row)).toBe(false);
    expect(h.queue.add).not.toHaveBeenCalled();

    h.tokenRepo.findOne.mockResolvedValue(
      makeToken({ nostr_room_state: 'created', room_id: SALE }),
    );
    h.membershipRepo.createQueryBuilder = jest
      .fn()
      .mockReturnValue(queryBuilderReturning([[row]]));
    await h.service.onRoomCreated({ saleAddress: SALE });

    expect(h.queue.add.mock.calls.map((c) => c[0].template.kind)).toEqual([
      NIP29_KIND.PUT_USER,
    ]);
  });

  it('restores eligible added members and moderators without resetting access or bypassing holds', async () => {
    const row = makeMembership({
      relay_state: 'added',
      access_state: 'granted',
    });
    const h = setup({ room: makeRoom({ muted: ['muted'] }), membership: row });
    const qb = queryBuilderReturning([
      [
        row,
        makeMembership({
          id: 2,
          relay_state: 'added',
          eligible: false,
          role: 'admin',
        }),
        makeMembership({ id: 3, relay_state: 'added', eligible: false }),
        makeMembership({
          id: 4,
          relay_state: 'added',
          member_address: 'muted',
        }),
        makeMembership({
          id: 5,
          relay_state: 'pending_remove',
          held_until_height: 123,
        }),
      ],
    ]);
    h.membershipRepo.createQueryBuilder.mockReturnValue(qb);
    await h.service.onRoomCreated({ saleAddress: SALE });
    expect(qb.andWhere).toHaveBeenCalledWith(expect.any(String), {
      states: expect.arrayContaining(['added']),
    });
    expect(h.queue.add.mock.calls.map(([job]) => job.template.tags[1])).toEqual(
      [
        ['p', PUBKEY],
        ['p', PUBKEY, 'admin'],
      ],
    );
    await h.service.onPublishAck({
      saleAddress: SALE,
      pubkey: PUBKEY,
      kind: 9000,
      ok: true,
    });
    expect(h.membershipRepo.update).not.toHaveBeenCalled();
    expect(h.membershipAccess.recordAccessTransition).not.toHaveBeenCalled();
  });

  it('never adds a member to a blocked room', async () => {
    const row = makeMembership({ relay_state: 'pending_add' });
    const h = setup({
      room: makeRoom(),
      token: makeToken({ nostr_room_state: 'blocked' }),
    });

    expect(await h.service.publishForRow(row)).toBe(false);
    expect(h.queue.add).not.toHaveBeenCalled();
    expect(h.membershipRepo.update).not.toHaveBeenCalled();
  });

  it.each([
    ['blocked', { nostr_room_state: 'blocked' }],
    ['never created', { nostr_room_state: 'pending', room_id: null }],
    ['failed before it was created', { nostr_room_state: 'failed' }],
    ['not requested yet', { nostr_room_state: 'none', room_id: null }],
  ] as const)(
    'marks a pending_remove removed without a 9001 when the room is %s',
    async (_label, token) => {
      const row = makeMembership({ relay_state: 'pending_remove' });
      const h = setup({ room: makeRoom(), token: makeToken(token) });

      expect(await h.service.publishForRow(row)).toBe(false);

      expect(h.queue.add).not.toHaveBeenCalled();
      expect(h.membershipRepo.update).toHaveBeenCalledWith(
        { id: row.id, relay_state: 'pending_remove' },
        { relay_state: 'removed' },
      );
      expect(h.membershipAccess.recordAccessTransition).toHaveBeenCalledWith(
        row,
        false,
        'eligibility_lost',
      );
    },
  );

  it.each(['pending', 'failed'] as const)(
    'holds a pending_remove in a %s room that went missing until its re-create',
    async (nostr_room_state) => {
      const row = makeMembership({ relay_state: 'pending_remove' });
      const h = setup({
        room: makeRoom(),
        token: makeToken({
          nostr_room_state,
          room_id: null,
          nostr_room_created_at: new Date(),
        }),
      });

      expect(await h.service.publishForRow(row)).toBe(false);

      expect(h.queue.add).not.toHaveBeenCalled();
      expect(h.membershipRepo.update).not.toHaveBeenCalled();
    },
  );

  it('records the loss once when another path already settled the row', async () => {
    const row = makeMembership({ relay_state: 'pending_remove' });
    const h = setup({
      room: makeRoom(),
      token: makeToken({ nostr_room_state: 'blocked' }),
    });
    h.membershipRepo.update.mockResolvedValue({ affected: 0 } as any);

    await h.service.publishForRow(row);

    expect(h.membershipAccess.recordAccessTransition).not.toHaveBeenCalled();
  });

  it.each([
    ['blocked', { nostr_room_state: 'blocked' }],
    ['never created', { nostr_room_state: 'pending', room_id: null }],
  ] as const)(
    'scan settles removals in a %s room and skips its adds',
    async (_label, token) => {
      const add = makeMembership({ id: 1, relay_state: 'pending_add' });
      const remove = makeMembership({
        id: 2,
        member_address: 'ak_other',
        member_pubkey: 'b'.repeat(64),
        relay_state: 'pending_remove',
      });
      const h = setup({ room: makeRoom(), token: makeToken(token) });
      h.membershipRepo.createQueryBuilder = jest
        .fn()
        .mockReturnValue(queryBuilderReturning([[add, remove]]));

      expect(await h.service.scanAndPublishPending()).toBe(0);

      expect(h.queue.add).not.toHaveBeenCalled();
      expect(h.membershipRepo.update).toHaveBeenCalledTimes(1);
      expect(h.membershipRepo.update).toHaveBeenCalledWith(
        { id: remove.id, relay_state: 'pending_remove' },
        { relay_state: 'removed' },
      );
    },
  );
});

describe('MembershipSyncService — onModuleInit relay gate', () => {
  it('relay NOT configured → does NOT register the periodic scan interval', () => {
    const h = setup(); // no relay creds on the injected config → dormant
    h.service.onModuleInit();
    expect(h.scheduler.addInterval).not.toHaveBeenCalled();
  });

  it('relay configured → registers the periodic scan interval and tears it down', () => {
    const h = setup({ relayConfigured: true });
    h.service.onModuleInit();
    expect(h.scheduler.addInterval).toHaveBeenCalledTimes(1);
    expect(h.scheduler.addInterval.mock.calls[0][0]).toBe(
      MEMBERSHIP_SYNC_SCAN_JOB,
    );

    h.scheduler.doesExist.mockReturnValue(true);
    h.service.onApplicationShutdown();
    expect(h.scheduler.deleteInterval).toHaveBeenCalledWith(
      MEMBERSHIP_SYNC_SCAN_JOB,
    );
    // Stop the live timer created by setInterval (unref'd, but clean up anyway).
    clearInterval(h.scheduler.addInterval.mock.calls[0][1] as NodeJS.Timeout);
  });
});

describe('isConfirmedRoom (room_id is the durable created-marker)', () => {
  it('true when nostr_room_state === "created"', () => {
    expect(isConfirmedRoom({ nostr_room_state: 'created' })).toBe(true);
  });

  it('true when room_id is set even if nostr_room_state was reset to "none"', () => {
    // The exact desync we observed: the 9007 ACK stamped room_id (group exists on
    // the relay), but a re-index / schema synchronize reset nostr_room_state back
    // to the default. The member must still be publishable.
    expect(
      isConfirmedRoom({ nostr_room_state: 'none', room_id: 'ct_abc' }),
    ).toBe(true);
  });

  it('false when neither signal is present (room not created yet)', () => {
    expect(isConfirmedRoom({ nostr_room_state: 'none', room_id: null })).toBe(
      false,
    );
    expect(isConfirmedRoom({ nostr_room_state: 'pending' })).toBe(false);
    expect(isConfirmedRoom(null)).toBe(false);
  });

  it('false for a blocked room, whatever its room_id says', () => {
    expect(
      isConfirmedRoom({ nostr_room_state: 'blocked', room_id: 'ct_abc' }),
    ).toBe(false);
  });
});
