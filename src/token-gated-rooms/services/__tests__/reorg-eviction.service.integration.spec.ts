import 'dotenv/config';
import { Repository } from 'typeorm';
import { SyncState } from '@/mdw-sync/entities/sync-state.entity';
import { createIsolatedSchema, IsolatedSchema } from '@/test/harness/db';
import { Token } from '@/tokens/entities/token.entity';
import { NIP29_KIND } from '../../nostr/nip29';
import { RoomMembership } from '../../entities/room-membership.entity';
import { ReorgEvictionService } from '../reorg-eviction.service';

const SALE = 'ct_sale';
const MEMBER = 'ak_member';
const PUBKEY = 'a'.repeat(64);
const DEPTH = 10;
const TIP = 1000;
const describeWithDb = process.env.DB_HOST ? describe : describe.skip;

function membership(
  over: Partial<RoomMembership> = {},
): Partial<RoomMembership> {
  return {
    sale_address: SALE,
    member_address: MEMBER,
    member_pubkey: PUBKEY,
    relay_state: 'added',
    ...over,
  };
}

let database: IsolatedSchema;
let membershipRepo: Repository<RoomMembership>;
let tokenRepo: Repository<Token>;
let syncStateRepo: Repository<SyncState>;

beforeAll(async () => {
  if (!process.env.DB_HOST) return;
  database = await createIsolatedSchema({
    entities: [RoomMembership, SyncState, Token],
  });
  membershipRepo = database.dataSource.getRepository(RoomMembership);
  tokenRepo = database.dataSource.getRepository(Token);
  syncStateRepo = database.dataSource.getRepository(SyncState);
}, 60_000);

beforeEach(async () => {
  await membershipRepo.clear();
  await tokenRepo.clear();
  await syncStateRepo.clear();
});

afterEach(() => jest.restoreAllMocks());
afterAll(async () => database?.drop());

async function setup({
  rows,
  tip = TIP,
  isConfiguredAdmin = false,
  withQueue = true,
  token,
}: {
  rows: Partial<RoomMembership>[];
  tip?: number | null;
  isConfiguredAdmin?: boolean;
  withQueue?: boolean;
  token?: Partial<Token>;
}) {
  await membershipRepo.insert(rows);
  if (tip !== null) {
    await syncStateRepo.insert({
      id: 'global',
      tip_height: tip,
      last_synced_height: tip,
      last_synced_hash: 'mh_tip',
    });
  }
  await tokenRepo.insert({
    sale_address: SALE,
    name: 'Reorg fixture',
    symbol: 'REORG',
    nostr_group_id: SALE,
    nostr_room_state: 'created',
    ...token,
  });

  const queue = { add: jest.fn().mockResolvedValue({ id: 'p' }) };
  const roomAdmins = { isConfiguredAdmin: () => isConfiguredAdmin };
  const config = {
    reorgConfirmationDepthBlocks: DEPTH,
    reconcileBatchSize: 500,
    publishMaxRetries: 5,
  };
  const service = new ReorgEvictionService(
    membershipRepo,
    tokenRepo,
    syncStateRepo,
    withQueue ? (queue as any) : null,
    roomAdmins as any,
    config as any,
  );

  return { service, queue };
}

function readRow(saleAddress = SALE) {
  return membershipRepo.findOneByOrFail({
    sale_address: saleAddress,
    member_address: MEMBER,
  });
}

describeWithDb('ReorgEvictionService.bufferEvictions', () => {
  it('sets held_until_height = tip + DEPTH and emits NO 9001; relay_state stays added', async () => {
    const { service, queue } = await setup({
      rows: [membership({ eligible: false, relay_state: 'added' })],
    });

    const buffered = await service.bufferEvictions([SALE]);

    expect(buffered).toBe(1);
    expect(queue.add).not.toHaveBeenCalled();
    const row = await readRow();
    expect(row.held_until_height).toBe(TIP + DEPTH);
    expect(row.relay_state).toBe('added');
  });

  it('pins a pending_remove row back to added under the hold (no immediate eviction)', async () => {
    const { service } = await setup({
      rows: [membership({ eligible: false, relay_state: 'pending_remove' })],
    });

    await service.bufferEvictions([SALE]);

    const row = await readRow();
    expect(row.relay_state).toBe('added');
    expect(row.held_until_height).toBe(TIP + DEPTH);
  });

  it('does NOT buffer an admin row (admin exemption §6.7)', async () => {
    const { service } = await setup({
      rows: [
        membership({
          role: 'admin',
          eligible: false,
          relay_state: 'added',
        }),
      ],
    });

    const buffered = await service.bufferEvictions([SALE]);

    expect(buffered).toBe(0);
    expect((await readRow()).held_until_height).toBeNull();
  });

  it('does NOT buffer a still-eligible row (only newly-ineligible are held)', async () => {
    const { service } = await setup({
      rows: [membership({ eligible: true, relay_state: 'added' })],
    });

    const buffered = await service.bufferEvictions([SALE]);

    expect(buffered).toBe(0);
    expect((await readRow()).held_until_height).toBeNull();
  });

  it('skips buffering when the current height is unknown', async () => {
    const { service, queue } = await setup({
      rows: [membership({ eligible: false })],
      tip: null,
    });

    const buffered = await service.bufferEvictions([SALE]);

    expect(buffered).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describeWithDb('ReorgEvictionService.flushDueEvictions (depth gate)', () => {
  it('publishes nothing when current < held_until_height (hold not passed)', async () => {
    const { service, queue } = await setup({
      rows: [
        membership({
          eligible: false,
          relay_state: 'added',
          held_until_height: TIP + 5,
        }),
      ],
      tip: TIP, // TIP < TIP+5 → not due
    });

    const { published, cancelled } = await service.flushDueEvictions();

    expect(published).toBe(0);
    expect(cancelled).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
    expect((await readRow()).held_until_height).toBe(TIP + 5);
  });

  it('publishes 9001 and clears held_until_height when current >= held and still ineligible', async () => {
    const { service, queue } = await setup({
      rows: [
        membership({
          eligible: false,
          relay_state: 'added',
          held_until_height: TIP - 1,
        }),
      ],
      tip: TIP, // TIP >= TIP-1 → due
    });

    const { published } = await service.flushDueEvictions();

    expect(published).toBe(1);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add.mock.calls[0][0].template.kind).toBe(
      NIP29_KIND.REMOVE_USER,
    );
    const row = await readRow();
    expect(row.held_until_height).toBeNull();
    expect(row.relay_state).toBe('pending_remove');
  });

  it('clears the hold before queueing the 9001, which the worker drops for a held row', async () => {
    const { service, queue } = await setup({
      rows: [membership({ held_until_height: TIP - 1 })],
    });
    let atEnqueue: RoomMembership | undefined;
    queue.add.mockImplementation(async () => {
      atEnqueue = await readRow();
      return { id: 'p' };
    });

    await service.flushDueEvictions();

    expect(atEnqueue).toMatchObject({
      relay_state: 'pending_remove',
      held_until_height: null,
    });
  });

  it('leaves a released pending_remove for the scan when queueing fails', async () => {
    const { service, queue } = await setup({
      rows: [membership({ held_until_height: TIP - 1 })],
    });
    queue.add.mockRejectedValue(new Error('Connection is closed'));

    const { published } = await service.flushDueEvictions();

    expect(published).toBe(0);
    expect(await readRow()).toMatchObject({
      relay_state: 'pending_remove',
      held_until_height: null,
    });
  });

  it.each([
    ['blocked', { nostr_room_state: 'blocked' }],
    ['never created', { nostr_room_state: 'pending', room_id: null }],
  ] as const)(
    'sends no 9001 for a room whose group is %s',
    async (_label, token) => {
      const { service, queue } = await setup({
        rows: [membership({ held_until_height: TIP - 1 })],
        token,
      });

      expect((await service.flushDueEvictions()).published).toBe(0);

      expect(queue.add).not.toHaveBeenCalled();
      expect(await readRow()).toMatchObject({
        relay_state: 'pending_remove',
        held_until_height: null,
      });
    },
  );

  it('cancels the eviction (clears hold, no publish) when the member is eligible again', async () => {
    const { service, queue } = await setup({
      rows: [
        membership({
          eligible: true,
          relay_state: 'added',
          held_until_height: TIP - 1,
        }),
      ],
      tip: TIP,
    });

    const { published, cancelled } = await service.flushDueEvictions();

    expect(published).toBe(0);
    expect(cancelled).toBe(1);
    expect(queue.add).not.toHaveBeenCalled();
    expect((await readRow()).relay_state).toBe('added');
  });

  it.each([
    { eligible: true },
    { role: 'admin' },
    { held_until_height: TIP + DEPTH },
  ] as Partial<RoomMembership>[])(
    'keeps concurrent changes to a due eviction %j',
    async (changed) => {
      const { service, queue } = await setup({
        rows: [
          membership({
            eligible: false,
            relay_state: 'added',
            held_until_height: TIP - 1,
          }),
        ],
        tip: TIP,
      });
      // Commit a change after the candidate read, before the eviction update.
      const findToken = tokenRepo.findOne.bind(tokenRepo);
      jest
        .spyOn(tokenRepo, 'findOne')
        .mockImplementationOnce(async (options) => {
          await database.dataSource.transaction((manager) =>
            manager.update(
              RoomMembership,
              { sale_address: SALE, member_address: MEMBER },
              changed,
            ),
          );
          return findToken(options);
        });

      const { published, cancelled } = await service.flushDueEvictions();

      expect(published).toBe(0);
      expect(cancelled).toBe(0);
      expect(queue.add).not.toHaveBeenCalled();
      expect(await readRow()).toMatchObject({
        relay_state: 'added',
        ...changed,
      });
    },
  );

  it('cancels (no 9001) for a configured-admin pubkey even if past depth', async () => {
    const { service, queue } = await setup({
      rows: [
        membership({
          eligible: false,
          relay_state: 'added',
          held_until_height: TIP - 1,
        }),
      ],
      tip: TIP,
      isConfiguredAdmin: true,
    });

    const { published, cancelled } = await service.flushDueEvictions();

    expect(published).toBe(0);
    expect(cancelled).toBe(1);
    expect(queue.add).not.toHaveBeenCalled();
    expect((await readRow()).held_until_height).toBeNull();
  });

  it('cancels (no 9001) for an unlinked row (null pubkey) — nothing to remove', async () => {
    const { service, queue } = await setup({
      rows: [
        membership({
          eligible: false,
          relay_state: 'added',
          held_until_height: TIP - 1,
          member_pubkey: null as any,
        }),
      ],
      tip: TIP,
    });

    const { published, cancelled } = await service.flushDueEvictions();

    expect(published).toBe(0);
    expect(cancelled).toBe(1);
    expect(queue.add).not.toHaveBeenCalled();
    expect((await readRow()).held_until_height).toBeNull();
  });

  it('is a no-op (no publish) when there is no publish queue (main mode)', async () => {
    const { service } = await setup({
      rows: [membership({ eligible: false, held_until_height: TIP - 1 })],
      tip: TIP,
      withQueue: false,
    });

    const { published, cancelled } = await service.flushDueEvictions();

    expect(published).toBe(0);
    expect(cancelled).toBe(0);
  });
});

describeWithDb(
  'ReorgEvictionService.bufferAllPendingEvictions (aex9 reorg entry)',
  () => {
    it('discovers at-risk rooms by their membership rows and buffers them', async () => {
      const { service } = await setup({
        rows: [
          membership({
            sale_address: 'ct_a',
            eligible: false,
            relay_state: 'added',
          }),
          membership({
            sale_address: 'ct_b',
            eligible: true,
            relay_state: 'added',
          }),
        ],
      });

      const buffered = await service.bufferAllPendingEvictions();

      expect(buffered).toBe(1);
      expect((await readRow('ct_a')).held_until_height).toBe(TIP + DEPTH);
      expect((await readRow('ct_b')).held_until_height).toBeNull();
    });

    it('returns 0 when no rooms have at-risk members', async () => {
      const { service } = await setup({
        rows: [membership({ eligible: true, relay_state: 'added' })],
      });

      expect(await service.bufferAllPendingEvictions()).toBe(0);
    });
  },
);
