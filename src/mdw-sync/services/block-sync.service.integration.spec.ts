import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { createEntityControllers } from '@/api-core/factories/entity-factory';
import { EntityConfig } from '@/api-core/types/entity-config.interface';
import { BaseSchema1718900000000 } from '@/migrations/1718900000000-BaseSchema';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { fetchJson } from '@/utils/common';
import { ENTITY_CONFIGS } from '../config/entity-configs';
import { KeyBlock } from '../entities/key-block.entity';
import { PluginSyncState } from '../entities/plugin-sync-state.entity';
import { SyncState } from '../entities/sync-state.entity';
import { Tx } from '../entities/tx.entity';
import { SyncDirectionEnum } from '../types/sync-direction';
import { BlockSyncService } from './block-sync.service';
import { LiveIndexerService } from './live-indexer.service';

jest.mock('@/utils/common', () => ({
  ...jest.requireActual('@/utils/common'),
  fetchJson: jest.fn(),
}));

const d = process.env.DB_HOST ? describe : describe.skip;
const MDW = 'https://mdw.test';

const keyBlock = (height: number) => ({
  hash: `kh_${height}`,
  height,
  prev_hash: `mh_${height - 1}`,
  prev_key_hash: `kh_${height - 1}`,
  state_hash: `bs_${height}`,
  beneficiary: 'ak_beneficiary',
  miner: 'ak_miner',
  time: 1_700_000_000_000 + height,
  transactions_count: 1,
  micro_blocks_count: 3,
  beneficiary_reward: '0',
  flags: 'ba_flags',
  info: 'cb_info',
  nonce: 1,
  pow: [1, 2],
  target: 1,
  version: 6,
});

const middlewareTx = (height: number) => ({
  hash: `th_${height}`,
  block_height: height,
  block_hash: `mh_${height}`,
  micro_index: 0,
  micro_time: 1_700_000_000_000 + height,
  signatures: [],
  encoded_tx: `tx_${height}`,
  tx: { type: 'ContractCallTx', contract_id: 'ct_1', function: 'post' },
});

// Range sync, live sync and the retained routes must keep working once
// micro_blocks is gone, without asking the middleware for micro blocks.
d('Block sync without micro blocks (integration)', () => {
  let db: IsolatedDb;
  let processBatch: jest.Mock;
  let blockSync: BlockSyncService;
  let isRelevant: (tx: Tx) => boolean;
  let pageLimit: number | undefined;

  const config = {
    get: (key: string, fallback?: unknown) =>
      ({ 'mdw.middlewareUrl': MDW, 'mdw.pageLimit': pageLimit })[key] ??
      fallback,
  };
  // The mock throws on these too, but a caller could swallow that error.
  const microBlockRequests = () =>
    (fetchJson as jest.Mock).mock.calls
      .map(([url]) => url as string)
      .filter((url) => url.includes('micro-blocks'));
  const rowVersions = async (table: 'key_blocks' | 'txs') =>
    db.dataSource.query(
      `SELECT hash, xmin::text, ctid::text FROM ${table} ORDER BY hash`,
    );

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      entities: [KeyBlock, Tx, SyncState, PluginSyncState],
      migrations: [BaseSchema1718900000000],
    });
    await db.dataSource.runMigrations();
    await db.dataSource.query('DROP TABLE micro_blocks');
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query('DELETE FROM txs');
    await db.dataSource.query('DELETE FROM key_blocks');
    await db.dataSource.query('DELETE FROM sync_state');
    (fetchJson as jest.Mock).mockReset().mockImplementation(async (url) => {
      if (url.includes('micro-blocks')) {
        throw new Error(`micro-block endpoint requested: ${url}`);
      }
      if (url.startsWith(`${MDW}/v3/key-blocks?`)) {
        return { data: [keyBlock(100), keyBlock(101)], next: null };
      }
      if (url.startsWith(`${MDW}/v3/key-blocks/`)) {
        return keyBlock(Number(url.split('kh_')[1]));
      }
      // Two transaction pages, so validation-style hash collection pages too.
      if (url.includes('cursor=2')) {
        return { data: [middlewareTx(101)], next: null };
      }
      return {
        data: [middlewareTx(100)],
        next: '/v3/transactions?cursor=2',
      };
    });
    isRelevant = () => true;
    pageLimit = undefined;
    processBatch = jest.fn().mockResolvedValue(undefined);
    blockSync = new BlockSyncService(
      db.dataSource.getRepository(Tx),
      db.dataSource.getRepository(KeyBlock),
      config as any,
      {
        filterRelevantTransactions: (txs: Tx[]) => txs.filter(isRelevant),
        processBatch,
      } as any,
    );
  });

  it('stores key blocks and every transaction page of a range, and re-syncs it idempotently', async () => {
    for (let run = 0; run < 2; run++) {
      await expect(blockSync.syncBlockRange(100, 101)).resolves.toEqual(
        new Map([
          [100, ['th_100']],
          [101, ['th_101']],
        ]),
      );
    }
    expect(microBlockRequests()).toEqual([]);

    const keyBlocks = await db.dataSource.query(
      'SELECT hash, height, micro_blocks_count FROM key_blocks ORDER BY height',
    );
    expect(keyBlocks).toEqual([
      { hash: 'kh_100', height: 100, micro_blocks_count: 3 },
      { hash: 'kh_101', height: 101, micro_blocks_count: 3 },
    ]);
    const txs = await db.dataSource.query(
      'SELECT hash, block_hash, block_height FROM txs ORDER BY block_height',
    );
    expect(txs).toEqual([
      { hash: 'th_100', block_hash: 'mh_100', block_height: 100 },
      { hash: 'th_101', block_hash: 'mh_101', block_height: 101 },
    ]);
    expect(processBatch).toHaveBeenCalledWith(
      [expect.objectContaining({ hash: 'th_100' })],
      SyncDirectionEnum.Backward,
    );
  });

  describe('key blocks', () => {
    it('are dated by the chain, with defaults for a missing nonce and pow', async () => {
      (fetchJson as jest.Mock).mockResolvedValue({
        data: [
          { ...keyBlock(100), nonce: undefined, pow: undefined },
          { ...keyBlock(101), nonce: 7 },
        ],
        next: null,
      });

      await blockSync.syncBlocks(100, 101);

      const blocks = await db.dataSource
        .getRepository(KeyBlock)
        .find({ order: { height: 'ASC' } });
      expect(
        blocks.map(({ nonce, pow, created_at }) => [nonce, pow, created_at]),
      ).toEqual([
        ['0', [], new Date(1_700_000_000_100)],
        ['7', [1, 2], new Date(1_700_000_000_101)],
      ]);
    });

    it('are read from every page', async () => {
      (fetchJson as jest.Mock)
        .mockResolvedValueOnce({
          data: [keyBlock(100)],
          next: '/v3/key-blocks?cursor=101',
        })
        .mockResolvedValueOnce({ data: [keyBlock(101)], next: null });

      await blockSync.syncBlocks(100, 101);

      expect(fetchJson).toHaveBeenLastCalledWith(
        `${MDW}/v3/key-blocks?cursor=101`,
      );
      expect(await db.dataSource.getRepository(KeyBlock).count()).toBe(2);
    });
  });

  // The middleware rejects a page size above 100.
  it.each([
    [100, 100, 1],
    [100, 199, 100],
    [100, 900, 100],
  ])(
    'asks for blocks %i-%i in pages of %i and never more than 100 transactions',
    async (from, to, blocksPerPage) => {
      pageLimit = 1000;

      await blockSync.syncBlockRange(from, to);

      const [blocks, txs] = (fetchJson as jest.Mock).mock.calls.map(
        ([url]) => new URL(url).searchParams,
      );
      expect(blocks.get('scope')).toBe(`gen:${from}-${to}`);
      expect(blocks.get('limit')).toBe(String(blocksPerPage));
      expect(txs.get('scope')).toBe(`gen:${from}-${to}`);
      expect(txs.get('limit')).toBe('100');
    },
  );

  describe('transactions', () => {
    const page = (...data: unknown[]) =>
      (fetchJson as jest.Mock).mockResolvedValue({ data, next: null });
    const storedHashes = async () =>
      (
        await db.dataSource.query('SELECT hash FROM txs ORDER BY block_height')
      ).map(({ hash }: { hash: string }) => hash);

    it('no plugin wants are not stored, but still count as seen on chain', async () => {
      // Validation deletes stored transactions that are missing from this map.
      isRelevant = ({ hash }) => hash === 'th_101';
      page(middlewareTx(100), middlewareTx(101));

      await expect(blockSync.syncTransactions(100, 101, true)).resolves.toEqual(
        new Map([
          [100, ['th_100']],
          [101, ['th_101']],
        ]),
      );

      expect(await storedHashes()).toEqual(['th_101']);
      expect(processBatch).toHaveBeenCalledTimes(1);
    });

    it('that send coins to their own sender are ignored', async () => {
      const spend = (height: number, recipient: string) => ({
        ...middlewareTx(height),
        tx: { type: 'SpendTx', sender_id: 'ak_a', recipient_id: recipient },
      });
      page(spend(100, 'ak_a'), spend(101, 'ak_b'));

      await expect(blockSync.syncTransactions(100, 101, true)).resolves.toEqual(
        new Map([[101, ['th_101']]]),
      );

      expect(await storedHashes()).toEqual(['th_101']);
    });

    it('reach plugins with what plugins stored on them before', async () => {
      page(middlewareTx(100));
      await blockSync.syncTransactions(100, 100, true);
      await db.dataSource.query(
        `UPDATE txs SET logs = '{"bcl": 1}', data = '{"dex": 2}'`,
      );
      processBatch.mockClear();

      await blockSync.syncTransactions(100, 100, true);

      expect(processBatch.mock.calls[0][0]).toEqual([
        expect.objectContaining({ logs: { bcl: 1 }, data: { dex: 2 } }),
      ]);
    });
  });

  describe('re-syncing stored rows', () => {
    it('leaves unchanged rows untouched', async () => {
      await blockSync.syncBlockRange(100, 101);
      const keyBlocks = await rowVersions('key_blocks');
      const txs = await rowVersions('txs');

      await blockSync.syncBlockRange(100, 101);

      await expect(rowVersions('key_blocks')).resolves.toEqual(keyBlocks);
      await expect(rowVersions('txs')).resolves.toEqual(txs);
    });

    it('still writes rows whose jsonb, NULL or scalar columns differ', async () => {
      await blockSync.syncBlockRange(100, 101);
      await db.dataSource.query(
        `UPDATE key_blocks SET pow = '[9]' WHERE height = 100`,
      );
      await db.dataSource.query(
        `UPDATE key_blocks SET hash = 'kh_forked' WHERE height = 101`,
      );
      await db.dataSource.query(
        `UPDATE txs SET raw = '{"forked": true}' WHERE hash = 'th_100'`,
      );
      await db.dataSource.query(
        `UPDATE txs SET contract_id = NULL WHERE hash = 'th_101'`,
      );

      await blockSync.syncBlockRange(100, 101);

      await expect(
        db.dataSource.query('SELECT pow, hash FROM key_blocks ORDER BY height'),
      ).resolves.toEqual([
        { pow: [1, 2], hash: 'kh_100' },
        { pow: [1, 2], hash: 'kh_101' },
      ]);
      await expect(
        db.dataSource.query(
          `SELECT raw->>'type' AS type, contract_id FROM txs ORDER BY hash`,
        ),
      ).resolves.toEqual([
        { type: 'ContractCallTx', contract_id: 'ct_1' },
        { type: 'ContractCallTx', contract_id: 'ct_1' },
      ]);
    });

    it('gives plugins each tx its own created_at when a page mixes new and unchanged rows', async () => {
      (fetchJson as jest.Mock).mockResolvedValue({
        data: [middlewareTx(100), middlewareTx(101)],
        next: null,
      });
      await blockSync.syncTransactions(100, 101, true);
      await db.dataSource.query(`DELETE FROM txs WHERE hash = 'th_101'`);
      processBatch.mockClear();

      await blockSync.syncTransactions(100, 101, true);

      expect(
        processBatch.mock.calls[0][0].map((tx: Tx) => tx.created_at.getTime()),
      ).toEqual([1_700_000_000_100, 1_700_000_000_101]);
    });
  });

  it('backfills a range backward without collecting hashes', async () => {
    await expect(blockSync.syncBlockRange(100, 101, true)).resolves.toEqual(
      new Map(),
    );

    const urls = (fetchJson as jest.Mock).mock.calls.map(
      ([url]) => url as string,
    );
    expect(urls).toContainEqual(expect.stringContaining('direction=backward'));
    expect(microBlockRequests()).toEqual([]);
    await expect(
      db.dataSource.query('SELECT hash FROM txs ORDER BY block_height'),
    ).resolves.toEqual([{ hash: 'th_100' }, { hash: 'th_101' }]);
  });

  it('serves retained routes from synced rows and generates no micro-block route', async () => {
    await blockSync.syncBlockRange(100, 101);
    const moduleRef = await Test.createTestingModule({
      controllers: createEntityControllers(ENTITY_CONFIGS),
      providers: ENTITY_CONFIGS.map((entityConfig: EntityConfig) => ({
        provide: getRepositoryToken(entityConfig.entity),
        useValue: db.dataSource.getRepository(entityConfig.entity),
      })),
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();

    try {
      const http = request(app.getHttpServer());

      const blocks = await http
        .get('/v2/mdw/key-blocks?includes=txs')
        .expect(200);
      expect(
        blocks.body.items.map((block: any) => [
          block.hash,
          block.txs.map((tx: any) => tx.hash),
        ]),
      ).toEqual([
        ['kh_101', ['th_101']],
        ['kh_100', ['th_100']],
      ]);

      const txs = await http.get('/v2/mdw/txs?includes=keyBlock').expect(200);
      expect(txs.body.items.map((tx: any) => tx.keyBlock.hash)).toEqual([
        'kh_101',
        'kh_100',
      ]);

      const stale = await http
        .get('/v2/mdw/key-blocks?includes=microBlocks')
        .expect(200);
      expect(stale.body.items[0]).not.toHaveProperty('microBlocks');

      await http
        .get('/v2/mdw/key-blocks?includes=txs.keyBlock.txs')
        .expect(400);
      await http.get('/v2/mdw/micro-blocks').expect(404);
    } finally {
      await app.close();
    }
  }, 30_000);

  it('saves a live key block, advances the live height and leaves a redelivery untouched', async () => {
    await db.dataSource.query(
      `INSERT INTO sync_state (id, last_synced_height, last_synced_hash, tip_height)
       VALUES ('global', 0, '', 0)`,
    );
    const live = new LiveIndexerService(
      db.dataSource.getRepository(Tx),
      db.dataSource.getRepository(KeyBlock),
      db.dataSource.getRepository(SyncState),
      config as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
    );
    const logged = jest.spyOn((live as any).logger, 'error');

    await live.handleKeyBlock({ hash: 'kh_102', height: 102 } as any);
    const firstWrite = await rowVersions('key_blocks');
    await live.handleKeyBlock({ hash: 'kh_102', height: 102 } as any);

    expect(logged).not.toHaveBeenCalled();
    await expect(rowVersions('key_blocks')).resolves.toEqual(firstWrite);
    expect(microBlockRequests()).toEqual([]);
    await expect(
      db.dataSource.query(
        `SELECT hash, height FROM key_blocks WHERE hash = 'kh_102'`,
      ),
    ).resolves.toEqual([{ hash: 'kh_102', height: 102 }]);
    await expect(
      db.dataSource.query(
        `SELECT live_synced_height, tip_height FROM sync_state WHERE id = 'global'`,
      ),
    ).resolves.toEqual([{ live_synced_height: 102, tip_height: 102 }]);
  });
});
