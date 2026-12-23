import 'dotenv/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Repository } from 'typeorm';
import { Account } from '@/account/entities/account.entity';
import { createIsolatedSchema, IsolatedSchema } from '@/test/harness/db';
import { RoomMembership } from '../entities/room-membership.entity';
import { RoomRetiredPubkey } from '../entities/room-retired-pubkey.entity';
import { TGR_PUBKEY_RETIRED } from '../events';
import { IdentityBackfillService } from './identity-backfill.service';
import { IdentityService } from './identity.service';

// The real module pulls @noble/* ESM that ts-jest cannot transform.
jest.mock('nostr-tools/nip19', () => ({
  decode: () => {
    throw new Error('invalid bech32');
  },
}));

const d = process.env.DB_HOST ? describe : describe.skip;

const MEMBER = 'ak_int_retire_member';
const OTHER = 'ak_int_retire_other';
const K1 = '1'.repeat(64);
const K2 = '2'.repeat(64);
const K3 = '3'.repeat(64);

/**
 * `setMemberPubkey` against Postgres: the CTE, the schema-qualified table names
 * and the row lock that makes it record the key it actually replaced.
 */
d('IdentityService.setMemberPubkey (integration)', () => {
  let db: IsolatedSchema;
  let memberships: Repository<RoomMembership>;
  let retired: Repository<RoomRetiredPubkey>;
  let emitter: EventEmitter2;
  let identity: IdentityService;

  beforeAll(async () => {
    db = await createIsolatedSchema({
      entities: [Account, RoomMembership, RoomRetiredPubkey],
    });
    memberships = db.dataSource.getRepository(RoomMembership);
    retired = db.dataSource.getRepository(RoomRetiredPubkey);
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  beforeEach(async () => {
    await memberships.clear();
    await retired.clear();
    emitter = new EventEmitter2();
    jest.spyOn(emitter, 'emit');
    identity = new IdentityService(
      db.dataSource.getRepository(Account),
      memberships,
      retired,
      { nostrLinkProvider: 'nostr' } as any,
      emitter,
    );
  });

  async function seed(
    sale: string,
    over: Partial<RoomMembership> = {},
  ): Promise<RoomMembership> {
    return memberships.save(
      memberships.create({
        sale_address: sale,
        member_address: MEMBER,
        member_pubkey: K1,
        eligible: true,
        relay_state: 'added',
        ...over,
      }),
    );
  }

  const entries = () =>
    retired.find({ order: { sale_address: 'ASC', pubkey: 'ASC' } });

  it('relink: replaces the key on every row and records the old one per room', async () => {
    await seed('ct_a');
    await seed('ct_b', { relay_state: 'removed' });
    await seed('ct_c', { member_address: OTHER });

    const result = await identity.setMemberPubkey(
      { member_address: MEMBER },
      K2,
    );

    expect(result.map((r) => [r.saleAddress, r.pubkey, r.relayState])).toEqual(
      expect.arrayContaining([
        ['ct_a', K1, 'added'],
        ['ct_b', K1, 'removed'],
      ]),
    );
    expect(
      (await entries()).map((e) => [
        e.sale_address,
        e.pubkey,
        e.member_address,
      ]),
    ).toEqual([
      ['ct_a', K1, MEMBER],
      ['ct_b', K1, MEMBER],
    ]);
    const rows = await memberships.find({ where: { member_address: MEMBER } });
    expect(rows.map((r) => r.member_pubkey)).toEqual([K2, K2]);
    // Another member's row is untouched.
    expect(
      (await memberships.findOneByOrFail({ member_address: OTHER }))
        .member_pubkey,
    ).toBe(K1);
    // The `removed` row's key is recorded but needs no immediate 9001.
    expect(emitter.emit).toHaveBeenCalledTimes(1);
    expect(emitter.emit).toHaveBeenCalledWith(TGR_PUBKEY_RETIRED, {
      saleAddress: 'ct_a',
      memberAddress: MEMBER,
      pubkey: K1,
    });
  });

  it('linking a null row or rewriting the same key records nothing; unlink records the old key', async () => {
    await seed('ct_a');
    await seed('ct_b', { member_pubkey: null as any });

    // ct_a: K1 → K1, ct_b: null → K1.
    await identity.setMemberPubkey({ member_address: MEMBER }, K1);
    expect(await entries()).toHaveLength(0);

    await identity.setMemberPubkey({ member_address: MEMBER }, null);
    expect((await entries()).map((e) => [e.sale_address, e.pubkey])).toEqual([
      ['ct_a', K1],
      ['ct_b', K1],
    ]);
  });

  it('by id: writes the other columns in the same statement', async () => {
    const row = await seed('ct_a');

    await identity.setMemberPubkey({ id: row.id }, K2, {
      eligible: false,
      role: 'admin',
      relay_state: 'pending_remove',
    });

    const after = await memberships.findOneByOrFail({ id: row.id });
    expect(after).toEqual(
      expect.objectContaining({
        member_pubkey: K2,
        eligible: false,
        role: 'admin',
        relay_state: 'pending_remove',
      }),
    );
    expect((await entries()).map((e) => e.pubkey)).toEqual([K1]);
  });

  it('retiring the same key again bumps retire_count and refreshes retired_at', async () => {
    await seed('ct_a');
    await identity.setMemberPubkey({ member_address: MEMBER }, K2);
    const [first] = await entries();
    await retired.update(
      { sale_address: 'ct_a', pubkey: K1 },
      { retired_at: new Date('2020-01-01T00:00:00Z') },
    );

    await identity.setMemberPubkey({ member_address: MEMBER }, K1);
    await identity.setMemberPubkey({ member_address: MEMBER }, K3);

    const byKey = new Map((await entries()).map((e) => [e.pubkey, e]));
    expect(first.retire_count).toBe(1);
    expect(byKey.get(K1).retire_count).toBe(2);
    expect(byKey.get(K1).retired_at.getTime()).toBeGreaterThan(
      new Date('2025-01-01T00:00:00Z').getTime(),
    );
    expect(byKey.get(K2).retire_count).toBe(1);
  });

  it('records the key it overwrote when a concurrent write committed first', async () => {
    await seed('ct_a');
    const other = db.dataSource.createQueryRunner();
    await other.connect();
    try {
      await other.startTransaction();
      const [{ pid }] = await other.query('SELECT pg_backend_pid() AS pid');
      // An uncommitted K1 → K2 write holds the row lock.
      await other.query(
        `UPDATE "${db.schema}"."room_membership" SET member_pubkey = $1 WHERE member_address = $2`,
        [K2, MEMBER],
      );

      const pending = identity.setMemberPubkey({ member_address: MEMBER }, K3);
      await waitUntilBlockedBy(db, pid);
      await other.commitTransaction();
      const result = await pending;

      // K2 is what this write replaced; recording K1 instead would leak K2.
      expect(result.map((r) => r.pubkey)).toEqual([K2]);
      expect((await entries()).map((e) => e.pubkey)).toEqual([K2]);
      expect(
        (await memberships.findOneByOrFail({ member_address: MEMBER }))
          .member_pubkey,
      ).toBe(K3);
    } finally {
      if (other.isTransactionActive) await other.rollbackTransaction();
      await other.release();
    }
  }, 30_000);
});

d('IdentityBackfillService (integration)', () => {
  let db: IsolatedSchema;

  beforeAll(async () => {
    db = await createIsolatedSchema({
      entities: [Account, RoomMembership, RoomRetiredPubkey],
    });
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  it('rewrites only the members that hold another key', async () => {
    const accounts = db.dataSource.getRepository(Account);
    const memberships = db.dataSource.getRepository(RoomMembership);
    const seed = async (
      member: string,
      linked: string | null,
      stored: (string | null)[],
    ) => {
      await accounts.save({
        address: member,
        links: linked ? { nostr: linked } : {},
      });
      await memberships.save(
        stored.map((key, i) => ({
          sale_address: `ct_${i}`,
          member_address: member,
          member_pubkey: key as any,
        })),
      );
    };
    await seed('ak_linked', K1, [K1, K1]);
    await seed('ak_mixed', K1, [K1, null]);
    await seed('ak_relinked', K2, [K1]);
    await seed('ak_unlinked', null, [null, null]);
    await seed('ak_was_linked', null, [K1, null]);

    const config = { nostrLinkProvider: 'nostr', backfillBatchSize: 2 } as any;
    const identity = new IdentityService(
      accounts,
      memberships,
      db.dataSource.getRepository(RoomRetiredPubkey),
      config,
      new EventEmitter2(),
    );
    const write = jest.spyOn(identity, 'setMemberPubkey');
    const backfill = new IdentityBackfillService(
      accounts,
      memberships,
      identity,
      config,
    );
    const written = () =>
      write.mock.calls.map(([target, key]) => [target, key]);
    const expected = { scanned: 5, linked: 3, unlinked: 2 };

    await expect(backfill.run()).resolves.toEqual(expected);
    expect(written()).toEqual([
      [{ member_address: 'ak_mixed' }, K1],
      [{ member_address: 'ak_relinked' }, K2],
      [{ member_address: 'ak_was_linked' }, null],
    ]);

    write.mockClear();
    await expect(backfill.run()).resolves.toEqual(expected);
    expect(written()).toEqual([]);
  });
});

/** Waits until a backend is blocked by `pid`, i.e. until the race is set up. */
async function waitUntilBlockedBy(
  db: IsolatedSchema,
  pid: number,
): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const rows = await db.dataSource.query(
      `SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
      [pid],
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('setMemberPubkey never waited for the row lock');
}
