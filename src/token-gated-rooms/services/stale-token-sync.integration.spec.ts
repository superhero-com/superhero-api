import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { BigNumber } from 'bignumber.js';
import { DataSource, Repository } from 'typeorm';
import {
  BCL_FUNCTIONS,
  MAX_TOKENS_TO_CHECK_WITHOUT_HOLDERS,
} from '@/configs/constants';
import { SyncState } from '@/mdw-sync/entities/sync-state.entity';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { TokenHolderService } from '@/plugins/bcl/services/token-holder.service';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { TokenHolder } from '@/tokens/entities/token-holders.entity';
import { Token } from '@/tokens/entities/token.entity';
import { TokensService } from '@/tokens/tokens.service';
import { fetchJson } from '@/utils/common';
import tgrConfig from '../config/tgr.config';
import { CommunityRoom } from '../entities/community-room.entity';
import { RoomMembership } from '../entities/room-membership.entity';
import { TokenBalance } from '../entities/token-balance.entity';
import { BalanceIndexerService } from './balance-indexer.service';
import { EligibilityService } from './eligibility.service';
import { StaleTokenSyncService } from './stale-token-sync.service';

jest.mock('@/utils/common', () => ({
  ...jest.requireActual('@/utils/common'),
  fetchJson: jest.fn(),
}));

const d = process.env.DB_HOST ? describe : describe.skip;
const sale = 'ct_sale';
const token = 'ct_token';
const unit = new BigNumber('1000000000000000000');

d('StaleTokenSyncService (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let tokens: Repository<Token>;
  let balances: Repository<TokenBalance>;
  let holders: Repository<TokenHolder>;
  let memberships: Repository<RoomMembership>;
  let snapshot: TokensService;
  let balanceIndexer: BalanceIndexerService;
  let trades: TokenHolderService;
  let eligibility: EligibilityService;
  let syncState: Repository<SyncState>;

  const sweeper = () =>
    new StaleTokenSyncService(
      tokens,
      snapshot,
      balanceIndexer,
      eligibility,
      syncState,
    );
  const tipAt = (tip_height: number) =>
    syncState.update({ id: 'global' }, { tip_height });
  const readToken = () =>
    tokens.findOneOrFail({
      where: { sale_address: sale },
      select: {
        holder_repair_id: true,
        last_tx_hash: true,
        last_sync_block_height: true,
      },
    });
  const holder = (address: string) => ({
    id: `${address}_${token}`,
    address,
    aex9_address: token,
    balance: unit,
  });
  const balance = (wallet: string) =>
    balances.findOneBy({ token_address: token, holder_address: wallet });
  const latest = (hash: string, block_height: number) =>
    jest
      .mocked(fetchJson)
      .mockResolvedValue({ data: [{ hash, block_height }] });
  const trade = async (wallet: string, hash: string, height: number) => {
    const emit = await ds.transaction(async (manager) => {
      const tokenRepo = manager.getRepository(Token);
      await tokenRepo.update(sale, {
        last_tx_hash: hash,
        last_sync_block_height: height,
      });
      return trades.updateTokenHolder(
        await tokenRepo.findOneByOrFail({ sale_address: sale }),
        {
          function: BCL_FUNCTIONS.buy,
          caller_id: wallet,
          hash,
          block_height: height,
        } as Tx,
        new BigNumber(1),
        manager,
      );
    });
    emit?.();
  };

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      migrations: [],
      entities: [
        Token,
        TokenHolder,
        TokenBalance,
        CommunityRoom,
        RoomMembership,
        SyncState,
      ],
    });
    ds = db.dataSource;
    await ds.synchronize();
    tokens = ds.getRepository(Token);
    balances = ds.getRepository(TokenBalance);
    holders = ds.getRepository(TokenHolder);
    memberships = ds.getRepository(RoomMembership);
    syncState = ds.getRepository(SyncState);
    snapshot = new TokensService(
      tokens,
      holders,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    const events = new EventEmitter2();
    balanceIndexer = new BalanceIndexerService(
      tokens,
      balances,
      events,
      tgrConfig(),
    );
    trades = new TokenHolderService(holders, snapshot, balanceIndexer);
    eligibility = new EligibilityService(
      ds.getRepository(CommunityRoom),
      memberships,
      balances,
      {
        getPubkeysForAddresses: async (addresses: string[]) =>
          new Map(addresses.map((address) => [address, 'a'.repeat(64)])),
      } as any,
      events,
      tgrConfig(),
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await memberships.clear();
    await balances.clear();
    await holders.clear();
    await tokens.clear();
    await syncState.clear();
    await syncState.insert({
      id: 'global',
      last_synced_height: 12,
      last_synced_hash: 'kh_tip',
      tip_height: 12,
    });
    const rooms = ds.getRepository(CommunityRoom);
    await rooms.clear();
    await tokens.insert({
      sale_address: sale,
      address: token,
      name: 'Token',
      symbol: 'TKN',
      has_nostr_room: true,
      last_tx_hash: 'th_old',
      last_sync_block_height: 10,
    });
    await rooms.insert({
      sale_address: sale,
      token_address: token,
      symbol: 'TKN',
      owner_address: 'ak_owner',
      min_token_threshold: unit,
    });
    jest
      .spyOn(snapshot, 'getToken')
      .mockImplementation((address) =>
        tokens.findOneBy({ sale_address: address }),
      );
    jest
      .spyOn(snapshot, '_loadHoldersFromContract')
      .mockImplementation(async () => [holder('ak_a')]);
    latest('th_missed', 11);
  });

  afterEach(() => jest.restoreAllMocks());

  it('restores a missed purchase after a later live trade and a sweeper restart', async () => {
    jest
      .mocked(snapshot._loadHoldersFromContract)
      .mockImplementationOnce(async () => {
        expect((await readToken()).holder_repair_id).toEqual(
          expect.any(String),
        );
        await trade('ak_b', 'th_live', 12);
        latest('th_live', 12);
        return [holder('ak_a')];
      });

    await expect(sweeper().runOnce()).resolves.toEqual({
      scanned: 1,
      healed: 0,
    });
    expect(await readToken()).toMatchObject({
      holder_repair_id: expect.any(String),
      last_tx_hash: 'th_live',
      last_sync_block_height: 12,
    });
    expect(await balance('ak_a')).toBeNull();
    expect((await balance('ak_b')).balance.eq(unit)).toBe(true);
    expect(
      (await holders.findOneByOrFail({ id: holder('ak_b').id })).balance.eq(
        unit,
      ),
    ).toBe(true);

    jest
      .mocked(snapshot._loadHoldersFromContract)
      .mockResolvedValue([holder('ak_a'), holder('ak_b')]);
    await expect(sweeper().runOnce()).resolves.toEqual({
      scanned: 1,
      healed: 1,
    });
    expect((await readToken()).holder_repair_id).toBeNull();
    expect((await balance('ak_a')).balance.eq(unit)).toBe(true);
    expect(await holders.existsBy({ id: holder('ak_a').id })).toBe(true);
    expect(
      await memberships.findOneBy({
        sale_address: sale,
        member_address: 'ak_a',
      }),
    ).toMatchObject({
      eligible: true,
      relay_state: 'pending_add',
    });
  });

  it('keeps repair work and live state if a trade commits during eligibility recomputation', async () => {
    const recompute = eligibility.recomputeRoomFromHolders.bind(eligibility);
    jest
      .spyOn(eligibility, 'recomputeRoomFromHolders')
      .mockImplementationOnce(async (saleAddress) => {
        await trade('ak_a', 'th_live', 12);
        return recompute(saleAddress);
      });

    await expect(sweeper().runOnce()).resolves.toEqual({
      scanned: 1,
      healed: 0,
    });

    expect(await readToken()).toMatchObject({
      holder_repair_id: expect.any(String),
      last_tx_hash: 'th_live',
      last_sync_block_height: 12,
    });
    expect((await balance('ak_a')).balance.eq(unit.times(2))).toBe(true);
  });

  it('keeps a newer repair marker and leaves a failed recomputation eligible for retry', async () => {
    const nextRepair = randomUUID();
    const recompute = jest.spyOn(eligibility, 'recomputeRoomFromHolders');
    recompute.mockImplementationOnce(async () => {
      await tokens.update(sale, { holder_repair_id: nextRepair });
      return 0;
    });
    const service = sweeper();

    await expect(service.runOnce()).resolves.toEqual({ scanned: 1, healed: 0 });
    expect((await readToken()).holder_repair_id).toBe(nextRepair);

    const log = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    recompute.mockRejectedValueOnce(new Error('interrupted recomputation'));
    await expect(service.runOnce()).resolves.toEqual({ scanned: 1, healed: 0 });
    expect((await readToken()).holder_repair_id).toEqual(expect.any(String));
    log.mockRestore();

    await expect(service.runOnce()).resolves.toEqual({ scanned: 1, healed: 1 });
    expect((await readToken()).holder_repair_id).toBeNull();
  });

  it('zeros omitted balances and preserves balances updated above the snapshot height', async () => {
    await balances.insert([
      {
        token_address: token,
        holder_address: 'ak_absent',
        balance: unit,
        updated_height: 10,
      },
      {
        token_address: token,
        holder_address: 'ak_recent',
        balance: unit,
        updated_height: 12,
      },
    ]);

    await expect(sweeper().runOnce()).resolves.toEqual({
      scanned: 1,
      healed: 1,
    });

    expect((await balance('ak_absent')).balance.isZero()).toBe(true);
    expect((await balance('ak_recent')).balance.eq(unit)).toBe(true);
    expect((await balance('ak_recent')).updated_height).toBe(12);
  });

  it('replaces a transfer-raised balance once its generation has closed', async () => {
    await balances.insert({
      token_address: token,
      holder_address: 'ak_a',
      balance: unit.times(11),
      updated_height: 12,
    });
    await tipAt(15);

    await expect(sweeper().runOnce()).resolves.toEqual({
      scanned: 1,
      healed: 1,
    });

    const repaired = await balance('ak_a');
    expect(repaired.balance.eq(unit)).toBe(true);
    expect(repaired.updated_height).toBe(14);
    expect((await readToken()).holder_repair_id).toBeNull();
  });

  it('rotates a bounded pending batch while continuing the ordinary scan', async () => {
    const limit = MAX_TOKENS_TO_CHECK_WITHOUT_HOLDERS;
    await tokens.insert(
      Array.from({ length: limit + 1 }, (_, i) => ({
        sale_address: `ct_pending_${String(i).padStart(3, '0')}`,
        address: token,
        name: 'Pending',
        symbol: 'PND',
        has_nostr_room: true,
        holder_repair_id: randomUUID(),
      })),
    );
    const read = jest.mocked(snapshot._loadHoldersFromContract);
    read.mockImplementation(async ({ sale_address }) => {
      if (sale_address === sale) return [holder('ak_a')];
      throw new Error('unavailable snapshot');
    });
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const service = sweeper();

    await expect(service.runOnce()).resolves.toEqual({
      scanned: limit + 1,
      healed: 1,
    });
    expect((await readToken()).holder_repair_id).toBeNull();
    read.mockClear();

    await expect(service.runOnce()).resolves.toEqual({ scanned: 2, healed: 0 });
    expect(read.mock.calls.map(([t]) => t.sale_address)).toEqual([
      `ct_pending_${String(limit).padStart(3, '0')}`,
    ]);
  });
});
