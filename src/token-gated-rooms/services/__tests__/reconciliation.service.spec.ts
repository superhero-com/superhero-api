import { NIP29_KIND } from '../../nostr/nip29';
import { CommunityRoom } from '../../entities/community-room.entity';
import { RoomMembership } from '../../entities/room-membership.entity';
import { RoomRetiredPubkey } from '../../entities/room-retired-pubkey.entity';
import { Token } from '@/tokens/entities/token.entity';
import {
  RETIRED_PUBKEY_SETTLE_MS,
  ReconciliationService,
} from '../reconciliation.service';
import { RoomAdminsService } from '../room-admins.service';

/**
 * Unit coverage for the rotating read-back reconciliation (Task 11 §A). Repos /
 * relay writer / publish queue / room-admins are stubbed; the focus is the diff
 * logic, the unlinked + admin exemptions, the reorg-hold skip, idempotency (no
 * spurious writes), and the SLA-coverage math. No DB, no relay.
 */

const SALE = 'ct_sale';
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const D = 'd'.repeat(64);
const BOT = 'f'.repeat(64);

function membership(over: Partial<RoomMembership> = {}): RoomMembership {
  return {
    id: 1,
    sale_address: SALE,
    member_address: 'ak_member',
    member_pubkey: A,
    role: 'member',
    eligible: true,
    relay_state: 'added',
    held_until_height: null as any,
    last_published_at: null as any,
    last_reconciled_at: null as any,
    updated_at: new Date(),
    ...over,
  } as RoomMembership;
}

function token(over: Partial<Token> = {}): Token {
  return {
    sale_address: SALE,
    nostr_group_id: SALE,
    nostr_room_state: 'created',
    ...over,
  } as unknown as Token;
}

interface Harness {
  service: ReconciliationService;
  queue: { add: jest.Mock };
  relay: {
    isHealthy: jest.Mock;
    fetchGroupMembers: jest.Mock;
    fetchGroupAdmins: jest.Mock;
  };
  relayMembers: Set<string>;
  convergeRoomAdmins: jest.Mock;
  markReconciledFor: string[];
  membershipRepo: { find: jest.Mock };
  retiredRepo: { find: jest.Mock; delete: jest.Mock };
  communityRoomRepo: { findOne: jest.Mock };
}

function setup(opts: {
  rows: RoomMembership[];
  relayMembers?: string[];
  tip?: number | null;
  isConfiguredAdmin?: (pubkey: string) => boolean;
  isHealthy?: boolean;
  rooms?: Token[];
  retired?: RoomRetiredPubkey[];
  relayAdmins?: string[];
  room?: Partial<CommunityRoom>;
  /** Builds the real RoomAdminsService (on the same queue/relay) instead of a stub. */
  configuredAdmins?: string[];
}): Harness {
  const relayMembers = new Set(opts.relayMembers ?? []);
  const markReconciledFor: string[] = [];

  const membershipRepo: any = {
    find: jest.fn(async ({ where }: any) => {
      return opts.rows.filter(
        (r) => !where?.sale_address || r.sale_address === where.sale_address,
      );
    }),
    update: jest.fn(async (where: any) => {
      if (where.sale_address) {
        markReconciledFor.push(where.sale_address);
      }
    }),
    createQueryBuilder: jest.fn(() => {
      throw new Error('reconcile unit tests should not hit maxStalenessMs qb');
    }),
  };

  const tokenRepo: any = {
    createQueryBuilder: jest.fn(() => {
      const qb: any = {
        where: jest.fn(() => qb),
        andWhere: jest.fn(() => qb),
        orderBy: jest.fn(() => qb),
        limit: jest.fn(() => qb),
        getMany: jest.fn(async () => opts.rooms ?? []),
      };
      return qb;
    }),
  };

  const syncStateRepo: any = {
    findOne: jest.fn(async () =>
      opts.tip === null || opts.tip === undefined
        ? { tip_height: 0 }
        : { tip_height: opts.tip },
    ),
  };

  const retiredRepo = {
    find: jest.fn(async ({ where }: any) =>
      (opts.retired ?? []).filter((r) => r.sale_address === where.sale_address),
    ),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
  };

  const queue = { add: jest.fn().mockResolvedValue({ id: 'p' }) };

  const relay = {
    pubkey: BOT,
    isHealthy: jest.fn().mockReturnValue(opts.isHealthy ?? true),
    fetchGroupMembers: jest.fn().mockResolvedValue(relayMembers),
    fetchGroupAdmins: jest
      .fn()
      .mockResolvedValue(new Set(opts.relayAdmins ?? [])),
  };

  const communityRoomRepo = {
    findOne: jest.fn(async () => opts.room ?? null),
  };

  const convergeRoomAdmins = jest.fn().mockResolvedValue(0);
  const roomAdmins = opts.configuredAdmins
    ? new RoomAdminsService(
        { nostrRoomAdmins: opts.configuredAdmins, publishMaxRetries: 5 } as any,
        queue as any,
        relay as any,
      )
    : {
        isConfiguredAdmin: jest.fn((pk: string) =>
          opts.isConfiguredAdmin ? opts.isConfiguredAdmin(pk) : false,
        ),
        convergeRoomAdmins,
      };

  const config = {
    reconcileBatchSize: 500,
    reconcileIntervalSec: 600,
    publishMaxRetries: 5,
  };

  const service = new ReconciliationService(
    membershipRepo,
    tokenRepo,
    syncStateRepo,
    queue as any,
    relay as any,
    roomAdmins as any,
    config as any,
    retiredRepo as any,
    communityRoomRepo as any,
  );

  return {
    service,
    queue,
    relay,
    relayMembers,
    convergeRoomAdmins,
    markReconciledFor,
    membershipRepo,
    retiredRepo,
    communityRoomRepo,
  };
}

describe('ReconciliationService.reconcileRoom diff', () => {
  it('re-adds (9000) an eligible+linked member missing from 39002', async () => {
    const { service, queue } = setup({
      rows: [membership({ id: 1, member_pubkey: A, eligible: true })],
      relayMembers: [], // 39002 missing A
    });

    const result = await service.reconcileRoom(token());

    expect(result.added).toBe(1);
    expect(result.removed).toBe(0);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add.mock.calls[0][0].template.kind).toBe(NIP29_KIND.PUT_USER);
  });

  it('re-removes (9001) a present-but-ineligible non-admin member', async () => {
    const { service, queue } = setup({
      rows: [membership({ id: 1, member_pubkey: A, eligible: false })],
      relayMembers: [A], // present on relay but desired-removed
    });

    const result = await service.reconcileRoom(token());

    expect(result.removed).toBe(1);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add.mock.calls[0][0].template.kind).toBe(
      NIP29_KIND.REMOVE_USER,
    );
  });

  it('39002 == desired → NO publishes (idempotent, no spurious writes)', async () => {
    const { service, queue } = setup({
      rows: [membership({ id: 1, member_pubkey: A, eligible: true })],
      relayMembers: [A], // already matches
    });

    const result = await service.reconcileRoom(token());

    expect(result.added).toBe(0);
    expect(result.removed).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('unlinked invariant: eligible+null-pubkey absent from 39002 is NOT drift-to-add', async () => {
    const { service, queue } = setup({
      rows: [membership({ id: 1, member_pubkey: null as any, eligible: true })],
      relayMembers: [],
    });

    const result = await service.reconcileRoom(token());

    expect(result.added).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('admin exemption: a configured-admin pubkey present in 39002 but ineligible is NOT removed', async () => {
    const { service, queue } = setup({
      rows: [
        membership({
          id: 1,
          member_pubkey: A,
          eligible: false,
          role: 'member',
        }),
      ],
      relayMembers: [A],
      isConfiguredAdmin: (pk) => pk === A,
    });

    const result = await service.reconcileRoom(token());

    expect(result.removed).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('admin exemption: a role=admin row present in 39002 but ineligible is NOT removed', async () => {
    const { service, queue } = setup({
      rows: [
        membership({ id: 1, member_pubkey: A, eligible: false, role: 'admin' }),
      ],
      relayMembers: [A],
    });

    const result = await service.reconcileRoom(token());

    expect(result.removed).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('reorg-hold skip: an unexpired held row still in 39002 is NOT treated as drift-to-remove', async () => {
    const { service, queue } = setup({
      rows: [
        membership({
          id: 1,
          member_pubkey: A,
          eligible: false,
          relay_state: 'added',
          held_until_height: 2000, // > tip → unexpired
        }),
      ],
      relayMembers: [A],
      tip: 1000,
    });

    const result = await service.reconcileRoom(token());

    expect(result.removed).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('expired hold no longer protects: a held row past depth IS drift-to-remove', async () => {
    const { service, queue } = setup({
      rows: [
        membership({
          id: 1,
          member_pubkey: A,
          eligible: false,
          relay_state: 'added',
          held_until_height: 500, // < tip → expired
        }),
      ],
      relayMembers: [A],
      tip: 1000,
    });

    const result = await service.reconcileRoom(token());

    expect(result.removed).toBe(1);
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('a relay pubkey with no desired-state row is left alone (not this task drift)', async () => {
    const { service, queue } = setup({
      rows: [],
      relayMembers: [B],
    });

    const result = await service.reconcileRoom(token());

    expect(result.removed).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('stamps last_reconciled_at and runs the admin converge for the room', async () => {
    const { service, convergeRoomAdmins, markReconciledFor } = setup({
      rows: [membership({ id: 1, member_pubkey: A, eligible: true })],
      relayMembers: [A],
    });

    await service.reconcileRoom(token());

    expect(markReconciledFor).toContain(SALE);
    expect(convergeRoomAdmins).toHaveBeenCalledWith(SALE, [], []);
  });
});

describe('ReconciliationService.reconcileRoom admin converge', () => {
  const moderator = (over: Partial<RoomMembership> = {}) =>
    membership({
      id: 2,
      member_address: 'ak_mod',
      member_pubkey: B,
      role: 'admin',
      ...over,
    });

  it('demotes a muted moderator and keeps the unmuted one', async () => {
    const { service, queue } = setup({
      rows: [
        moderator(),
        moderator({
          id: 3,
          member_address: 'ak_muted',
          member_pubkey: C,
          eligible: false,
        }),
      ],
      relayMembers: [B, C],
      relayAdmins: [B, C, BOT],
      room: { sale_address: SALE, muted: ['ak_muted'] },
      configuredAdmins: [],
    });

    await service.reconcileRoom(token());

    const published = queue.add.mock.calls.map(([job]) => job.template);
    expect(published.map((t) => [t.kind, t.tags[1]])).toEqual([
      [NIP29_KIND.SET_ROLES, ['p', C, 'member']],
    ]);
  });

  it('does not read the room when it has no moderators', async () => {
    const { service, communityRoomRepo } = setup({
      rows: [membership({ id: 1, member_pubkey: A })],
      relayMembers: [A],
      relayAdmins: [BOT],
    });

    await service.reconcileRoom(token());

    expect(communityRoomRepo.findOne).not.toHaveBeenCalled();
  });

  it('skips the converge when the 39001 read fails, but still reconciles members', async () => {
    const { service, relay, queue, convergeRoomAdmins, markReconciledFor } =
      setup({
        rows: [membership({ id: 1, member_pubkey: A, eligible: true })],
        relayMembers: [],
      });
    relay.fetchGroupAdmins.mockRejectedValueOnce(
      new Error('Relay admin read timed out'),
    );

    const result = await service.reconcileRoom(token());

    expect(convergeRoomAdmins).not.toHaveBeenCalled();
    expect(result.added).toBe(1);
    expect(queue.add.mock.calls[0][0].template.kind).toBe(NIP29_KIND.PUT_USER);
    expect(markReconciledFor).toContain(SALE);
  });

  it('reads the 39001 admins before the rows', async () => {
    const { service, relay, membershipRepo } = setup({
      rows: [moderator()],
      relayMembers: [B],
      relayAdmins: [B],
    });

    await service.reconcileRoom(token());

    expect(relay.fetchGroupAdmins.mock.invocationCallOrder[0]).toBeLessThan(
      membershipRepo.find.mock.invocationCallOrder[0],
    );
  });

  it('demotes only admins that are neither configured nor moderators, never plain members', async () => {
    // A member, B moderator, C ex-moderator, D a key dropped from TG_ROOM_ADMINS.
    const { service, queue } = setup({
      rows: [
        membership({ id: 1, member_pubkey: A }),
        moderator(),
        membership({ id: 3, member_address: 'ak_exmod', member_pubkey: C }),
      ],
      relayMembers: [A, B, C, D],
      relayAdmins: [B, C, D, BOT],
      configuredAdmins: [],
    });

    await service.reconcileRoom(token());

    const published = queue.add.mock.calls.map(([job]) => job.template);
    expect(published).toHaveLength(2);
    expect(published.map((t) => t.kind)).toEqual([
      NIP29_KIND.SET_ROLES,
      NIP29_KIND.SET_ROLES,
    ]);
    expect(published.map((t) => t.tags[1])).toEqual(
      expect.arrayContaining([
        ['p', C, 'member'],
        ['p', D, 'member'],
      ]),
    );
  });
});

function retiredKey(over: Partial<RoomRetiredPubkey> = {}): RoomRetiredPubkey {
  return {
    sale_address: SALE,
    pubkey: B,
    member_address: 'ak_member',
    retire_count: 1,
    retired_at: new Date(),
    ...over,
  };
}

describe('ReconciliationService.reconcileRoom retired keys', () => {
  it('removes (9001) a retired key still in 39002 and keeps its entry', async () => {
    const { service, queue, retiredRepo } = setup({
      rows: [membership({ id: 1, member_pubkey: A, eligible: true })],
      relayMembers: [A, B],
      retired: [retiredKey({ pubkey: B })],
    });

    const result = await service.reconcileRoom(token());

    expect(result).toEqual(
      expect.objectContaining({ removed: 0, retiredRemoved: 1 }),
    );
    expect(queue.add).toHaveBeenCalledTimes(1);
    const job = queue.add.mock.calls[0][0];
    expect(job.template.kind).toBe(NIP29_KIND.REMOVE_USER);
    expect(job.template.tags[1]).toEqual(['p', B]);
    expect(job.meta.reason).toBe('reconcile:reconcile-retired');
    expect(retiredRepo.delete).not.toHaveBeenCalled();
  });

  it('drops the entry of a retired key a row uses again, without a 9001', async () => {
    const { service, queue, retiredRepo } = setup({
      rows: [membership({ id: 1, member_pubkey: B, eligible: true })],
      relayMembers: [B],
      retired: [retiredKey({ pubkey: B, retire_count: 3 })],
    });

    const result = await service.reconcileRoom(token());

    expect(result.retiredRemoved).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
    expect(retiredRepo.delete).toHaveBeenCalledWith({
      sale_address: SALE,
      pubkey: B,
      retire_count: 3,
    });
  });

  it('drops an absent retired key only once it has settled', async () => {
    const old = new Date(Date.now() - RETIRED_PUBKEY_SETTLE_MS - 60_000);
    const C = 'c'.repeat(64);
    const { service, queue, retiredRepo } = setup({
      rows: [],
      relayMembers: [],
      retired: [
        retiredKey({ pubkey: B, retired_at: old }),
        retiredKey({ pubkey: C, retired_at: new Date() }),
      ],
    });

    await service.reconcileRoom(token());

    expect(queue.add).not.toHaveBeenCalled();
    expect(retiredRepo.delete).toHaveBeenCalledTimes(1);
    expect(retiredRepo.delete).toHaveBeenCalledWith(
      expect.objectContaining({ pubkey: B }),
    );
  });

  it('never removes the bot key or a configured admin, and drops their entries', async () => {
    const { service, queue, retiredRepo } = setup({
      rows: [],
      relayMembers: [BOT, A],
      retired: [retiredKey({ pubkey: BOT }), retiredKey({ pubkey: A })],
      isConfiguredAdmin: (pk) => pk === A,
    });

    const result = await service.reconcileRoom(token());

    expect(result.retiredRemoved).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
    expect(retiredRepo.delete).toHaveBeenCalledTimes(2);
  });

  it('reads the retired keys before the rows', async () => {
    const { service, retiredRepo, membershipRepo } = setup({
      rows: [membership({ id: 1, member_pubkey: A })],
      relayMembers: [A],
    });

    await service.reconcileRoom(token());

    expect(retiredRepo.find.mock.invocationCallOrder[0]).toBeLessThan(
      membershipRepo.find.mock.invocationCallOrder[0],
    );
  });
});

describe('ReconciliationService.reconcileBatch rotation + health', () => {
  it('skips the run when the relay writer is unhealthy (no read-back, no publish)', async () => {
    const { service, queue } = setup({
      rows: [],
      rooms: [token()],
      isHealthy: false,
    });

    const result = await service.reconcileBatch();

    expect(result.roomsScanned).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('advances + wraps the rotating cursor when the page is shorter than the batch', async () => {
    const { service } = setup({
      rows: [membership({ id: 1, member_pubkey: A, eligible: true })],
      relayMembers: [A],
      rooms: [token({ sale_address: SALE })],
    });

    const result = await service.reconcileBatch();

    expect(result.roomsScanned).toBe(1);
    // Page < batch → cursor wraps to '' for the next rotation.
    expect(service.getCursor()).toBe('');
    expect(result.nextCursor).toBeNull();
  });

  it('reconciles the rest of the page after a room fails while the relay stays healthy', async () => {
    const { service, relay, markReconciledFor } = setup({
      rows: [],
      rooms: [
        token({ sale_address: 'ct_first', nostr_group_id: 'ct_first' }),
        token({ sale_address: 'ct_second', nostr_group_id: 'ct_second' }),
      ],
    });
    relay.fetchGroupMembers.mockRejectedValueOnce(
      new Error('Relay membership read failed: closed'),
    );

    const result = await service.reconcileBatch();

    expect(relay.fetchGroupMembers).toHaveBeenCalledTimes(2);
    expect(markReconciledFor).toEqual(['ct_second']);
    expect(result.roomsScanned).toBe(2);
    expect(service.getCursor()).toBe('');
    expect(result.nextCursor).toBeNull();
  });

  it('stops once a room read marks the relay down and resumes after that room', async () => {
    const { service, relay } = setup({
      rows: [],
      rooms: [
        token({ sale_address: 'ct_first', nostr_group_id: 'ct_first' }),
        token({ sale_address: 'ct_second', nostr_group_id: 'ct_second' }),
      ],
    });
    relay.fetchGroupMembers.mockImplementationOnce(async () => {
      relay.isHealthy.mockReturnValue(false);
      throw new Error('Relay membership read timed out');
    });

    const result = await service.reconcileBatch();

    expect(relay.fetchGroupMembers).toHaveBeenCalledTimes(1);
    expect(result.roomsScanned).toBe(1);
    // A short page that was cut off does not wrap: ct_second goes next run.
    expect(service.getCursor()).toBe('ct_first');
    expect(result.nextCursor).toBe('ct_first');
  });
});

describe('ReconciliationService SLA coverage math', () => {
  it('default knobs (500 × 144 runs/day) cover ≥ 54,000 rooms/day', () => {
    const { service } = setup({ rows: [] });
    // TG_RECONCILE_BATCH_SIZE=500, TG_RECONCILE_INTERVAL=10m → 144 runs/day → 72,000.
    expect(service.slaCoveragePerDay()).toBe(72000);
    expect(service.slaCoveragePerDay()).toBeGreaterThanOrEqual(54000);
  });
});
