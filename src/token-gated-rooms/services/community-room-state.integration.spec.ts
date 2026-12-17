import 'dotenv/config';
import { BigNumber } from 'bignumber.js';
import { NodeInvocationError } from '@aeternity/aepp-sdk';
import { Logger } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SchedulerRegistry } from '@nestjs/schedule';
import { DATABASE_CONFIG } from '@/configs/database';
import { Account } from '@/account/entities/account.entity';
import { Token } from '@/tokens/entities/token.entity';
import { CommunityRoom } from '../entities/community-room.entity';
import { RoomMembership } from '../entities/room-membership.entity';
import { RoomRetiredPubkey } from '../entities/room-retired-pubkey.entity';
import { TokenBalance } from '../entities/token-balance.entity';
import { PublishRoomStore } from '../queues/publish-room.store';
import { RoomStateService } from './room-state.service';
import {
  CommunityRoomBackfillService,
  recoverConfirmedRoomPolicies,
} from './community-room-backfill.service';
import { EligibilityService } from './eligibility.service';
import { IdentityService } from './identity.service';
import { TGR_COMMUNITY_UPSERTED, TGR_ROOM_RETRY_REQUESTED } from '../events';
import { RoomBackfillService } from './room-backfill.service';

/**
 * DB integration (Task 04; harness pattern mirrors Task 02 /
 * `entities/migrations.integration.spec.ts`): a real Postgres backs the backfill
 * and a simulated live management change. The chain reads (`get_state` /
 * `get_community_management`) are stubbed on `RoomStateService.getContract` so the
 * test is deterministic and offline; only the DB I/O is real.
 *
 * Isolation: runs in a DEDICATED `tgr04_test` schema (created/dropped here) with
 * `synchronize: true`, so `token` + `community_room` contain ONLY the seeds of
 * this test — the whole-registry backfill is naturally scoped and never touches
 * the shared `public` schema (which holds 54k real tokens).
 *
 * Asserts:
 *  - backfill populates `community_room` for a mix of community + `[TG]` tokens,
 *    stamps `state_synced_at`, processes stalest-first, and is resumable after a
 *    mid-run interruption;
 *  - re-running over synced rooms is idempotent (no events);
 *  - a simulated management change re-reads + updates the row and re-emits
 *    `tgr.community.upserted` with the diff;
 *  - raw thresholds round-trip through numeric without precision loss;
 *  - the roomless-token provisioning cron skips `blocked` rooms.
 *
 * Requires the local Postgres (`DB_HOST`); auto-skips otherwise so unit-only runs
 * stay green.
 */
const HAS_DB = !!process.env.DB_HOST;
const d = HAS_DB ? describe : describe.skip;

const SCHEMA = 'tgr04_test';
const SALE_COMMUNITY = 'ct_tgr04_sale_community';
const SALE_TG = 'ct_tgr04_sale_tg';
const TOKEN_COMMUNITY = 'ct_tgr04_token_community';
const TOKEN_TG = 'ct_tgr04_token_tg';
const MGMT = 'ct_tgr04_mgmt';

d('Community-room state indexer (integration)', () => {
  let ds: DataSource;
  let tokenRepo: Repository<Token>;
  let roomRepo: Repository<CommunityRoom>;
  let emitter: EventEmitter2;
  let roomState: RoomStateService;
  let eligibility: EligibilityService;
  let backfill: CommunityRoomBackfillService;

  // Mutable chain state our stubbed contract reads return.
  let managementBySale: Record<string, string | undefined>;
  let stateByMgmt: Record<string, any>;

  const installChainStub = (svc: RoomStateService) => {
    (svc as any).getContract = jest.fn(async (address: string) => {
      if (address in stateByMgmt) {
        return {
          get_state: async () => ({ decodedResult: stateByMgmt[address] }),
        };
      }
      // Factory: like mainnet, it fails the call for a sale with no community.
      return {
        get_community_management: async (sale: string) => {
          if (!managementBySale[sale]) {
            throw new NodeInvocationError('Maps: Key does not exist');
          }
          return { decodedResult: managementBySale[sale] };
        },
      };
    });
  };

  beforeAll(async () => {
    // Bootstrap the isolated schema on a throwaway connection.
    const boot = new DataSource({
      ...(DATABASE_CONFIG as any),
      synchronize: false,
      entities: [],
    });
    await boot.initialize();
    await boot.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await boot.query(`CREATE SCHEMA "${SCHEMA}"`);
    await boot.destroy();

    ds = new DataSource({
      ...(DATABASE_CONFIG as any),
      schema: SCHEMA,
      synchronize: true, // empty schema → entities create token + community_room
      entities: [
        Token,
        Account,
        CommunityRoom,
        RoomMembership,
        RoomRetiredPubkey,
        TokenBalance,
      ],
    });
    await ds.initialize();

    tokenRepo = ds.getRepository(Token);
    roomRepo = ds.getRepository(CommunityRoom);
  }, 60_000);

  beforeEach(async () => {
    await ds.getRepository(RoomMembership).clear();
    await ds.getRepository(RoomRetiredPubkey).clear();
    await ds.getRepository(TokenBalance).clear();
    await ds.getRepository(Account).clear();
    emitter = new EventEmitter2();
    eligibility = new EligibilityService(
      roomRepo,
      ds.getRepository(RoomMembership),
      ds.getRepository(TokenBalance),
      new IdentityService(
        ds.getRepository(Account),
        ds.getRepository(RoomMembership),
        ds.getRepository(RoomRetiredPubkey),
        { nostrLinkProvider: 'nostr' } as any,
        emitter,
      ),
      emitter,
      {} as any,
    );
    roomState = new RoomStateService(
      roomRepo,
      {
        sdk: {
          getContext: () => ({}),
          api: { getContract: async (id: string) => ({ id, active: true }) },
        },
      } as any,
      emitter,
      eligibility,
    );
    installChainStub(roomState);
    backfill = new CommunityRoomBackfillService(
      tokenRepo,
      roomRepo,
      roomState,
      emitter,
      new SchedulerRegistry(),
      { backfillBatchSize: 1, roomProvisionBatchSize: 500 } as any, // tiny batches exercise resumability
      { isHealthy: () => true } as any,
    );
    await roomRepo.clear();
    await tokenRepo.clear();

    await tokenRepo.save([
      tokenRepo.create({
        sale_address: SALE_COMMUNITY,
        address: TOKEN_COMMUNITY,
        name: 'CommunityToken',
        symbol: 'COMM',
        owner_address: 'ak_comm_owner',
        creator_address: 'ak_comm_creator',
        last_sync_block_height: 500,
      }),
      tokenRepo.create({
        sale_address: SALE_TG,
        address: TOKEN_TG,
        name: 'TgToken',
        symbol: 'TG',
        owner_address: 'ak_tg_owner',
        creator_address: 'ak_tg_creator',
        last_sync_block_height: 600,
      }),
    ]);

    managementBySale = {
      [SALE_COMMUNITY]: MGMT,
      [SALE_TG]: undefined, // no community → [TG] defaults
    };
    stateByMgmt = {
      [MGMT]: {
        owner: 'ak_dao_owner',
        minimum_token_threshold: 1000000000000000000n,
        is_private: true,
        moderator_accounts: new Set(['ak_mod_1']),
        muted_user_ids: new Set(['npub_mute_1']),
        meta_info: new Map(),
      },
    };
  });

  afterAll(async () => {
    if (ds?.isInitialized) {
      await ds.destroy();
    }
    const cleanup = new DataSource({
      ...(DATABASE_CONFIG as any),
      synchronize: false,
      entities: [],
    });
    await cleanup.initialize();
    await cleanup.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await cleanup.destroy();
  }, 60_000);

  it('backfill populates community_room for community + [TG] tokens, stamping state_synced_at', async () => {
    const result = await backfill.run();
    expect(result.processed).toBe(2);

    const community = await roomRepo.findOneByOrFail({
      sale_address: SALE_COMMUNITY,
    });
    expect(community.is_community).toBe(true);
    expect(community.is_private).toBe(true);
    expect(community.owner_address).toBe('ak_dao_owner');
    expect(community.min_token_threshold.toFixed()).toBe('1000000000000000000');
    expect(community.moderators).toEqual(['ak_mod_1']);
    expect(community.muted).toEqual(['npub_mute_1']);
    expect(community.state_synced_at).toBeInstanceOf(Date);
    expect(community.created_height).toBe(500);

    const tg = await roomRepo.findOneByOrFail({ sale_address: SALE_TG });
    expect(tg.is_community).toBe(false);
    expect(tg.is_private).toBe(false);
    expect(tg.min_token_threshold.toFixed()).toBe('0');
    expect(tg.moderators).toEqual([]);
    expect(tg.muted).toEqual([]);
    expect(tg.owner_address).toBe('ak_tg_owner');
    expect(tg.state_synced_at).toBeInstanceOf(Date);
  });

  it('processes the stalest-first and is resumable after a mid-run interruption', async () => {
    // Process only the first (stalest / never-synced) token, then "crash".
    const first = await backfill.run({ maxBatches: 1 });
    expect(first.processed).toBe(1);
    expect(await roomRepo.count()).toBe(1); // exactly one room synced so far

    // Re-run: the already-synced row drops out of the NULLS-FIRST selection, so
    // only the remaining token is processed → run completes the rest.
    const second = await backfill.run();
    expect(second.processed).toBe(1);
    expect(await roomRepo.count()).toBe(2);
  });

  it('re-running over already-synced rooms emits nothing (idempotent)', async () => {
    await backfill.run();
    const events: any[] = [];
    emitter.on(TGR_COMMUNITY_UPSERTED, (p) => events.push(p));

    // Force a full re-sweep by clearing the cursor (simulate a reconcile pass).
    await ds.query(
      `UPDATE "${SCHEMA}"."community_room" SET "state_synced_at" = NULL`,
    );
    const result = await backfill.run();

    expect(result.processed).toBe(2);
    expect(result.emitted).toBe(0); // nothing changed → no events
    expect(events).toHaveLength(0);
  });

  it('a live management change updates the row and emits the diff', async () => {
    await backfill.run(); // seed the community room

    const received: any[] = [];
    emitter.on(TGR_COMMUNITY_UPSERTED, (p) => received.push(p));

    // Simulate the on-chain change: threshold up, add a moderator, mute someone.
    stateByMgmt[MGMT] = {
      owner: 'ak_dao_owner',
      minimum_token_threshold: 2000000000000000000n,
      is_private: true,
      moderator_accounts: new Set(['ak_mod_1', 'ak_mod_2']),
      muted_user_ids: new Set(['npub_mute_1', 'npub_mute_2']),
      meta_info: new Map(),
    };

    const token = await tokenRepo.findOneByOrFail({
      sale_address: SALE_COMMUNITY,
    });
    const upsert = await roomState.readAndUpsertRoomState(token);
    expect(upsert.emitted).toBe(true);

    const row = await roomRepo.findOneByOrFail({
      sale_address: SALE_COMMUNITY,
    });
    expect(row.min_token_threshold.toFixed()).toBe('2000000000000000000');
    expect([...row.moderators].sort()).toEqual(['ak_mod_1', 'ak_mod_2']);
    expect([...row.muted].sort()).toEqual(['npub_mute_1', 'npub_mute_2']);

    expect(received).toHaveLength(1);
    const payload = received[0];
    expect(payload.saleAddress).toBe(SALE_COMMUNITY);
    expect(payload.changed.threshold).toBe(true);
    expect(payload.changed.moderators).toEqual({
      added: ['ak_mod_2'],
      removed: [],
    });
    expect(payload.changed.muted).toEqual({
      added: ['npub_mute_2'],
      removed: [],
    });
    expect(payload.changed.owner).toBeUndefined();
  });

  it('round-trips a raw 24-digit threshold through numeric (no precision loss)', async () => {
    const huge = '123456789012345678901234'; // > Number.MAX_SAFE_INTEGER
    stateByMgmt[MGMT].minimum_token_threshold = BigInt(huge);
    await backfill.run();
    const row = await roomRepo.findOneByOrFail({
      sale_address: SALE_COMMUNITY,
    });
    expect(row.min_token_threshold).toBeInstanceOf(BigNumber);
    expect(row.min_token_threshold.toFixed()).toBe(huge);
  });

  const recover = (limit = 1, cursor = '') =>
    recoverConfirmedRoomPolicies(
      tokenRepo,
      roomState,
      limit,
      cursor,
      new Logger('TestPolicyRecovery'),
    );

  async function seedInvalidated(saleAddress: string, tokenAddress: string) {
    await tokenRepo.update(saleAddress, {
      nostr_room_state: 'created',
      room_id: saleAddress,
      market_cap: new BigNumber(0),
      holders_count: 1,
    });
    await roomRepo.save({
      sale_address: saleAddress,
      token_address: tokenAddress,
      owner_address: 'ak_original_owner',
      symbol: 'TGR',
      is_community: false,
      is_private: false,
      state_synced_at: null,
    });
  }

  it('recovers an invalidated confirmed community below the provisioning thresholds', async () => {
    await seedInvalidated(SALE_COMMUNITY, TOKEN_COMMUNITY);
    const addresses = ['ak_small', 'ak_mod_1', 'ak_muted', 'ak_holder'];
    const pubkeys = addresses.map((_, i) => String(i + 1).repeat(64));
    await ds.getRepository(Account).save(
      addresses.map((address, i) => ({
        address,
        links: { nostr: pubkeys[i] },
      })),
    );
    const members = ds.getRepository(RoomMembership);
    await members.save(
      addresses.map((address, i) => ({
        sale_address: SALE_COMMUNITY,
        member_address: address,
        member_pubkey: pubkeys[i],
        eligible: true,
        relay_state: 'pending_add' as const,
      })),
    );
    await ds.getRepository(TokenBalance).save(
      addresses.map((address, i) => ({
        token_address: TOKEN_COMMUNITY,
        holder_address: address,
        balance: new BigNumber(i === 0 ? 5 : 20),
      })),
    );
    stateByMgmt[MGMT] = {
      ...stateByMgmt[MGMT],
      minimum_token_threshold: 10n,
      muted_user_ids: ['ak_muted'],
    };

    const store = new PublishRoomStore(tokenRepo);
    const grant = (pubkey: string) =>
      store.load(SALE_COMMUNITY, {
        memberChange: { action: 'grant', role: 'member', pubkey },
      });
    let proceed: () => void;
    const paused = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    let reached: () => void;
    const started = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const recompute = eligibility.recomputeRoomFromHolders.bind(eligibility);
    const interrupt = jest
      .spyOn(eligibility, 'recomputeRoomFromHolders')
      .mockImplementationOnce(async (...args) => {
        await recompute(...args);
        reached();
        await paused;
        throw new Error('interrupted while recovering membership');
      });

    const recovery = recover();
    try {
      await Promise.race([started, recovery]);
      expect(await grant(pubkeys[3])).toBeUndefined();
      expect(
        await store.load(SALE_COMMUNITY, {
          memberChange: {
            action: 'remove',
            role: 'member',
            pubkey: 'f'.repeat(64),
          },
        }),
      ).toBeDefined();
    } finally {
      proceed();
      await recovery;
      interrupt.mockRestore();
    }
    expect(await recovery).toMatchObject({ processed: 0, failed: 1 });
    expect(
      await roomRepo.findOneByOrFail({ sale_address: SALE_COMMUNITY }),
    ).toMatchObject({
      is_community: false,
      is_private: false,
      state_synced_at: null,
    });
    expect(await grant(pubkeys[3])).toBeUndefined();

    expect(await recover()).toMatchObject({ processed: 1, failed: 0 });
    const room = await roomRepo.findOneByOrFail({
      sale_address: SALE_COMMUNITY,
    });
    expect(room).toMatchObject({
      is_community: true,
      is_private: true,
      moderators: ['ak_mod_1'],
      muted: ['ak_muted'],
      state_synced_at: expect.any(Date),
    });
    expect(room.min_token_threshold.toFixed()).toBe('10');
    expect(
      await members.findOneByOrFail({ member_address: 'ak_mod_1' }),
    ).toMatchObject({ role: 'admin' });
    expect(await grant(pubkeys[0])).toBeUndefined();
    expect(await grant(pubkeys[2])).toBeUndefined();
    expect(await grant(pubkeys[3])).toBeDefined();
  });

  it('advances past a failed chain read while recovering a genuine non-community room', async () => {
    await seedInvalidated(SALE_COMMUNITY, TOKEN_COMMUNITY);
    await seedInvalidated(SALE_TG, TOKEN_TG);
    jest
      .spyOn(roomState as any, 'resolveManagement')
      .mockRejectedValueOnce(new Error('chain read failed'));

    const first = await recover();
    expect(first).toMatchObject({ failed: 1, nextCursor: SALE_COMMUNITY });
    expect(
      await roomRepo.findOneByOrFail({ sale_address: SALE_COMMUNITY }),
    ).toMatchObject({
      owner_address: 'ak_original_owner',
      state_synced_at: null,
    });
    expect(await recover(1, first.nextCursor)).toMatchObject({
      processed: 1,
      failed: 0,
    });
    expect(
      await roomRepo.findOneByOrFail({ sale_address: SALE_TG }),
    ).toMatchObject({
      owner_address: 'ak_tg_owner',
      is_community: false,
      is_private: false,
      state_synced_at: expect.any(Date),
    });
  });

  it('recovers a pending historical room identified only by the manifest', async () => {
    await tokenRepo.update(SALE_COMMUNITY, { nostr_room_state: 'pending' });
    expect(await recover()).toMatchObject({ processed: 0, failed: 0 });
    expect(
      await recoverConfirmedRoomPolicies(
        tokenRepo,
        roomState,
        1,
        '',
        new Logger('TestPolicyRecovery'),
        [SALE_COMMUNITY],
      ),
    ).toMatchObject({ processed: 1, failed: 0 });
    expect(
      await roomRepo.findOneByOrFail({ sale_address: SALE_COMMUNITY }),
    ).toMatchObject({
      is_private: true,
      state_synced_at: expect.any(Date),
    });
    expect(
      await tokenRepo.findOneByOrFail({ sale_address: SALE_COMMUNITY }),
    ).toMatchObject({
      nostr_room_state: 'pending',
      room_id: null,
    });
  });

  it('provisions a lower-ranked room in batches of one and retries the unreadable creator until recovery', async () => {
    await tokenRepo.update(SALE_COMMUNITY, {
      market_cap: new BigNumber(1000),
      holders_count: 2,
    });
    await tokenRepo.update(SALE_TG, {
      market_cap: new BigNumber(100),
      holders_count: 2,
    });
    const publish = jest.fn();
    const rooms = new RoomBackfillService(
      tokenRepo,
      roomRepo,
      null,
      { add: publish } as any,
      null,
      emitter,
      {
        nostrRelayUrl: 'ws://relay',
        nostrBotNsec: 'nsec1test',
        publishMaxRetries: 0,
      } as any,
    );
    const changed = jest.fn();
    const retry = jest.fn();
    emitter.on(TGR_COMMUNITY_UPSERTED, changed);
    emitter.on(TGR_ROOM_RETRY_REQUESTED, retry);

    const tick = async (saleAddress: string, ok: boolean) => {
      changed.mockClear();
      retry.mockClear();
      publish.mockClear();
      expect(await backfill.provisionRoomlessTokens(1)).toBe(1);
      const events = [...changed.mock.calls, ...retry.mock.calls];
      expect(events).toHaveLength(1);
      expect(events[0][0].saleAddress).toBe(saleAddress);
      await rooms.onCommunityUpserted(events[0][0]);
      expect(publish).toHaveBeenCalledTimes(1);
      await rooms.onPublishAck({ saleAddress, kind: 9007, ok });
    };

    await tick(SALE_COMMUNITY, false);
    await tick(SALE_COMMUNITY, false);
    expect(changed).not.toHaveBeenCalled();
    await tick(SALE_TG, true);
    expect(
      (await tokenRepo.findOneByOrFail({ sale_address: SALE_TG })).room_id,
    ).toBe(SALE_TG);
    await tick(SALE_COMMUNITY, true);
    expect(changed).not.toHaveBeenCalled();
    expect(
      (await tokenRepo.findOneByOrFail({ sale_address: SALE_COMMUNITY }))
        .room_id,
    ).toBe(SALE_COMMUNITY);
    expect(await backfill.provisionRoomlessTokens(1)).toBe(0);
  });

  it('cycles through pending and failed rooms when all need retries', async () => {
    await tokenRepo.update(SALE_COMMUNITY, {
      market_cap: new BigNumber(1000),
      holders_count: 2,
      nostr_room_state: 'failed',
    });
    await tokenRepo.update(SALE_TG, {
      market_cap: new BigNumber(100),
      holders_count: 2,
      nostr_room_state: 'pending',
    });
    await backfill.run();
    const retries: string[] = [];
    emitter.on(TGR_ROOM_RETRY_REQUESTED, ({ saleAddress }) =>
      retries.push(saleAddress),
    );
    for (let i = 0; i < 3; i++) await backfill.provisionRoomlessTokens(1);
    expect(retries).toEqual([SALE_COMMUNITY, SALE_TG, SALE_COMMUNITY]);
  });

  it('the provisioning cron skips a blocked room', async () => {
    for (const sale of [SALE_COMMUNITY, SALE_TG]) {
      await tokenRepo.update(
        { sale_address: sale },
        { market_cap: new BigNumber(1000), holders_count: 2 },
      );
    }
    await tokenRepo.update(
      { sale_address: SALE_TG },
      { nostr_room_state: 'blocked' },
    );
    const upsert = jest.spyOn(roomState, 'readAndUpsertRoomState');

    try {
      expect(await backfill.provisionRoomlessTokens(500)).toBe(1);
      expect(upsert.mock.calls.map(([t]) => t.sale_address)).toEqual([
        SALE_COMMUNITY,
      ]);
      await roomRepo.update(SALE_COMMUNITY, { deleted: true });
      expect(await backfill.provisionRoomlessTokens(500)).toBe(0);
      expect(upsert).toHaveBeenCalledTimes(1);
    } finally {
      upsert.mockRestore();
    }
  });
});
