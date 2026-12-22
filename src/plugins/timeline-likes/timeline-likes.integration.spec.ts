import 'dotenv/config';
import { decode, encode, Encoding, hash } from '@aeternity/aepp-sdk';
import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import camelcaseKeysDeep from 'camelcase-keys-deep';
import request from 'supertest';
import { ACTIVE_NETWORK } from '@/configs/network';
import { KeyBlock } from '@/mdw-sync/entities/key-block.entity';
import { PluginFailedTransaction } from '@/mdw-sync/entities/plugin-failed-transaction.entity';
import { PluginSyncState } from '@/mdw-sync/entities/plugin-sync-state.entity';
import { SyncState } from '@/mdw-sync/entities/sync-state.entity';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { BlockSyncService } from '@/mdw-sync/services/block-sync.service';
import { BlockValidationService } from '@/mdw-sync/services/block-validation.service';
import { PluginBatchProcessorService } from '@/mdw-sync/services/plugin-batch-processor.service';
import { PluginFailedTransactionService } from '@/mdw-sync/services/plugin-failed-transaction.service';
import { PluginRegistryService } from '@/mdw-sync/services/plugin-registry.service';
import { SyncDirectionEnum } from '@/mdw-sync/types/sync-direction';
import { toMdwTx } from '@/mdw-sync/utils/to-mdw-tx';
import { BaseSchema1718900000000 } from '@/migrations/1718900000000-BaseSchema';
import { PluginFailedTransactionRetry1718900000041 } from '@/migrations/1718900000041-PluginFailedTransactionRetry';
import { TimelineLikes1797926401000 } from '@/migrations/1797926401000-TimelineLikes';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { fetchJson } from '@/utils/common';
import { TimelineLikesBackfill } from './timeline-likes-backfill.service';
import { TimelineLikesSync } from './timeline-likes-sync.service';
import { TimelineDeployment } from './timeline-likes.config';
import { TimelineLikesController } from './timeline-likes.controller';
import { TimelineLikesPlugin } from './timeline-likes.plugin';
import { TimelineLikesStore } from './timeline-likes.store';

jest.mock('@/utils/common', () => ({
  ...jest.requireActual('@/utils/common'),
  fetchJson: jest.fn(),
}));

const d = process.env.DB_HOST ? describe : describe.skip;
const MDW = ACTIVE_NETWORK.middlewareUrl;
const POST = '42_v3';
const accountAddress = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.AccountAddress);
const contractAddress = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.ContractAddress);
const txHash = (id: number) => encode(Buffer.alloc(32, id), Encoding.TxHash);

const CONTRACT = contractAddress(3);
const DEPLOYMENT: TimelineDeployment = {
  network: ACTIVE_NETWORK.networkId,
  contract: CONTRACT,
  height: 8,
};
const [alice, bob, payer] = [5, 6, 7].map(accountAddress);
// A contract acts under the account address with the same key.
const proxy = { contract: contractAddress(20), account: accountAddress(20) };
const other = { contract: contractAddress(21), account: accountAddress(21) };

interface LikeLog {
  name: 'PostLiked' | 'PostUnliked';
  actor: string;
  emitter: string;
}
/** A middleware transaction and the events it emitted, in execution order. */
interface Mined {
  json: any;
  events: LikeLog[];
}

const like = (actor: string, emitter: string = CONTRACT): LikeLog => ({
  name: 'PostLiked',
  actor,
  emitter,
});
const unlike = (actor: string): LikeLog => ({
  name: 'PostUnliked',
  actor,
  emitter: CONTRACT,
});

const topic = (bytes: Uint8Array) =>
  BigInt('0x' + Buffer.from(bytes).toString('hex')).toString();
// base32hex of the names' blake2b-256, computed outside this codebase.
const EVENT_HASHES = {
  PostLiked: 'RKCD618PPLSLQQ838LRVN1EN2UTNHDQG1G3ALH4I4O4UR74KD4R0====',
  PostUnliked: 'AGH36N4A5P4UOV2AOO2N7668HTHPRRC14FS5SJLBIE6UDAIICG0G====',
};
const args = ({ name, actor }: LikeLog) => [
  topic(decode(actor as `ak_${string}`)),
  name === 'PostLiked' ? '1' : '0',
];
// Receipts list the newest event first, log rows number them from the oldest.
const receiptLog = (events: LikeLog[]) =>
  [...events].reverse().map((event) => ({
    address: event.emitter,
    topics: [topic(hash(event.name)), ...args(event)],
    data: encode(Buffer.from(POST), Encoding.ContractBytearray),
  }));
const logRows = ({ json, events }: Mined) =>
  events.map((event, log_idx) => ({
    contract_id: CONTRACT,
    call_tx_hash: json.hash,
    block_hash: json.block_hash,
    height: json.block_height,
    log_idx,
    event_hash: EVENT_HASHES[event.name],
    args: args(event),
    data: POST,
    ext_caller_contract_id: event.emitter === CONTRACT ? null : event.emitter,
  }));

const mined = (id: number, tx: any, events: LikeLog[] = []): Mined => ({
  json: {
    hash: txHash(id),
    block_height: 9,
    block_hash: 'mh_a',
    micro_index: 0,
    micro_time: 1_700_000_000_000 + id,
    signatures: [],
    tx,
  },
  events,
});
const call = (
  id: number,
  caller: string,
  events: LikeLog[],
  contract: string = CONTRACT,
) =>
  mined(
    id,
    {
      type: 'ContractCallTx',
      caller_id: caller,
      contract_id: contract,
      return_type: 'ok',
      log: receiptLog(events),
    },
    events,
  );
const creation = (id: number, contract: string, events: LikeLog[]) =>
  mined(
    id,
    {
      type: 'ContractCreateTx',
      owner_id: payer,
      contract_id: contract,
      return_type: 'ok',
      log: receiptLog(events),
    },
    events,
  );
const sponsored = ({ json, events }: Mined): Mined => ({
  json: {
    ...json,
    tx: {
      type: 'PayingForTx',
      payer_id: payer,
      tx: { signatures: [], tx: json.tx },
    },
  },
  events,
});
// The middleware reports nothing about how a sponsored creation executed.
const sponsoredCreation = (id: number, events: LikeLog[]) =>
  sponsored(mined(id, { type: 'ContractCreateTx', owner_id: payer }, events));
const at = (tx: Mined, place: { block_height?: number; block_hash?: string }) =>
  ({ ...tx, json: { ...tx.json, ...place } }) as Mined;

d('Timeline likes (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;
  let warn: jest.SpyInstance;
  let chain: Mined[];
  let tip: number;
  let pageSize: number;

  const middleware = (address: string): any => {
    const url = new URL(address);
    const path = url.pathname.slice(new URL(MDW).pathname.length);
    const scope = url.searchParams.get('scope') ?? '';
    const [from, to] = scope.replace('gen:', '').split('-').map(Number);
    const inScope = chain.filter(
      ({ json }) => json.block_height >= from && json.block_height <= to,
    );
    if (path === '/v3/status') return { mdw_height: tip };
    if (path === '/v3/key-blocks') return { data: [], next: null };
    if (path === '/v3/transactions')
      return { data: inScope.map(({ json }) => json), next: null };
    if (path === '/v3/contracts/logs') {
      const rows = inScope.flatMap(logRows);
      const start = Number(url.searchParams.get('cursor') ?? 0);
      const end = start + pageSize;
      url.searchParams.set('cursor', String(end));
      return {
        data: rows.slice(start, end),
        next: end < rows.length ? `${path}?${url.searchParams}` : null,
      };
    }
    const tx = chain.find(({ json }) => path.endsWith(`/${json.hash}`));
    if (!tx) throw new Error(`404 ${address}`);
    return tx.json;
  };
  const fetched = () => (fetchJson as jest.Mock).mock.calls.map(([url]) => url);

  /** A freshly started indexer: nothing is remembered but the database. */
  const start = async (deployment: TimelineDeployment | null = DEPLOYMENT) => {
    const { dataSource } = db;
    const txs = dataSource.getRepository(Tx);
    const syncStates = dataSource.getRepository(PluginSyncState);
    const store = new TimelineLikesStore(dataSource, deployment);
    const plugin = new TimelineLikesPlugin(
      txs,
      syncStates,
      new TimelineLikesSync(null!, store),
      store,
      new TimelineLikesBackfill(dataSource, store),
    );
    const settings: Record<string, unknown> = {
      'mdw.middlewareUrl': MDW,
      'mdw.reorgDepth': 5,
    };
    const config = {
      get: (key: string, fallback?: unknown) => settings[key] ?? fallback,
    } as any;
    const registry = new PluginRegistryService([plugin], syncStates);
    await registry.initializePluginSyncStates();
    const processor = new PluginBatchProcessorService(
      registry,
      new PluginFailedTransactionService(
        dataSource.getRepository(PluginFailedTransaction),
        txs,
        dataSource.getRepository(SyncState),
        dataSource,
        registry,
        config,
      ),
      syncStates,
    );
    const validation = new BlockValidationService(
      txs,
      config,
      processor,
      new BlockSyncService(
        txs,
        dataSource.getRepository(KeyBlock),
        config,
        processor,
      ),
    );
    return {
      store,
      plugin,
      /** Indexes the newest blocks and drops what is no longer in them. */
      validate: () => validation.validateAndRefreshBlocks(),
      /** One tick of the catch-up loop, covering closed generations. */
      backfill: () => plugin.catchUpToHeight(tip),
    };
  };
  /** An indexer that has already covered everything below the tip. */
  const startCovered = async () => {
    const indexer = await start();
    await indexer.backfill();
    return indexer;
  };

  const serve = async (store: TimelineLikesStore) => {
    const module = await Test.createTestingModule({
      controllers: [TimelineLikesController],
      providers: [{ provide: TimelineLikesStore, useValue: store }],
    }).compile();
    const served = module.createNestApplication();
    await served.init();
    return served;
  };
  const get = (query: Record<string, unknown>, status = 200) =>
    request(app.getHttpServer())
      .get('/timeline-likes')
      .query(query)
      .expect(status);
  const likes = async (wallet?: string) => {
    const { body } = await get({ ids: POST, wallet });
    return [body.posts[0].count, body.posts[0].liked];
  };
  const stored = (table: string) =>
    db.dataSource.query(`SELECT * FROM ${table}`);

  const blockedWriters = async (expected: number) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const waiting = await db.dataSource.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (waiting.length === expected) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Never saw ${expected} blocked writers`);
  };

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [
        KeyBlock,
        PluginFailedTransaction,
        PluginSyncState,
        SyncState,
        Tx,
      ],
      migrations: [
        BaseSchema1718900000000,
        PluginFailedTransactionRetry1718900000041,
        TimelineLikes1797926401000,
      ],
    });
    await db.dataSource.runMigrations();
    app = await serve(new TimelineLikesStore(db.dataSource, DEPLOYMENT));
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query(
      'TRUNCATE txs, timeline_like_coverage, plugin_failed_transaction, plugin_sync_state CASCADE',
    );
    chain = [];
    tip = 10;
    pageSize = 100;
    (fetchJson as jest.Mock)
      .mockReset()
      .mockImplementation(async (url: string) => middleware(url));
    // Nest's testing module turns error logging back on.
    Logger.overrideLogger(false);
    warn = jest.spyOn(Logger.prototype, 'warn');
  });

  afterEach(() => jest.restoreAllMocks());

  describe('counting', () => {
    const people = [
      call(1, alice, [like(alice)]),
      sponsored(call(2, bob, [like(bob)])),
    ];

    it('credits the caller of a like, sponsored or not', async () => {
      const { validate } = await startCovered();
      chain = people;

      await validate();

      await expect(likes(alice)).resolves.toEqual([2, true]);
      await expect(likes(bob)).resolves.toEqual([2, true]);
      await expect(likes(payer)).resolves.toEqual([2, false]);
      await expect(likes()).resolves.toEqual([2, false]);
    });

    it('takes a contract off again when it unlikes what its init liked', async () => {
      const { validate } = await startCovered();
      chain = [...people, creation(3, proxy.contract, [like(proxy.account)])];
      await validate();
      await expect(likes(proxy.account)).resolves.toEqual([3, true]);

      chain.push(call(4, payer, [unlike(proxy.account)], proxy.contract));
      await validate();

      await expect(likes(proxy.account)).resolves.toEqual([2, false]);
      await expect(likes(alice)).resolves.toEqual([2, true]);
    });

    it('never takes an unlike whose like is missing off other people', async () => {
      const { validate } = await startCovered();
      chain = [
        ...people,
        sponsoredCreation(3, [like(proxy.account)]),
        call(4, payer, [unlike(proxy.account)], proxy.contract),
      ];

      await validate();

      await expect(stored('timeline_like_events')).resolves.toHaveLength(3);
      await expect(likes(alice)).resolves.toEqual([2, true]);
    });

    it('reads a sponsored creation from its log rows', async () => {
      chain = [...people, sponsoredCreation(3, [like(proxy.account)])];
      const { backfill, validate } = await start();

      await backfill();
      await validate();
      await expect(likes(proxy.account)).resolves.toEqual([3, true]);

      chain.push(call(4, payer, [unlike(proxy.account)], proxy.contract));
      await validate();
      await expect(likes(proxy.account)).resolves.toEqual([2, false]);
    });

    it('ignores failed calls, other contracts and its own deployment', async () => {
      const reverted = call(1, alice, [like(alice)]);
      reverted.json.tx.return_type = 'revert';
      const failed = call(2, alice, [like(alice)]);
      failed.json.tx.return_type = 'error';
      const { validate } = await startCovered();
      chain = [
        reverted,
        failed,
        call(3, alice, [like(alice, other.contract)]),
        creation(4, CONTRACT, []),
      ];

      await validate();

      await expect(likes(alice)).resolves.toEqual([0, false]);
      await expect(stored('txs')).resolves.toHaveLength(4);
      await expect(stored('plugin_failed_transaction')).resolves.toEqual([]);
    });

    it('warns about a generalized account call, which has no receipt', async () => {
      const { validate } = await startCovered();
      const { json } = call(1, alice, []);
      const inner = { ...json.tx, log: null, return_type: null };
      chain = [
        mined(1, {
          type: 'GAMetaTx',
          ga_id: alice,
          return_type: 'ok',
          tx: { signatures: [], tx: inner },
        }),
      ];

      await validate();

      expect(warn).toHaveBeenCalledWith(expect.stringContaining(json.hash));
      await expect(stored('plugin_failed_transaction')).resolves.toEqual([]);
    });

    it('parks a call it cannot read without losing the others', async () => {
      const incomplete = call(1, alice, [like(alice)]);
      delete incomplete.json.tx.log;
      const wrongActor = call(2, bob, [like(bob), like(alice)]);
      const { validate } = await startCovered();
      chain = [incomplete, wrongActor, call(3, payer, [like(payer)])];

      await validate();

      await expect(likes(payer)).resolves.toEqual([1, true]);
      const parked = await stored('plugin_failed_transaction');
      expect(parked.map((row) => row.tx_hash).sort()).toEqual(
        [incomplete, wrongActor].map(({ json }) => json.hash).sort(),
      );
    });
  });

  describe('forks', () => {
    const original = call(1, alice, [like(alice)]);
    const remined = (change: object): Mined => {
      const { json } = at(original, { block_hash: 'mh_b' });
      return { json: { ...json, tx: { ...json.tx, ...change } }, events: [] };
    };

    it.each([
      ['reverted', { return_type: 'revert', log: [] }],
      ['with no events', { log: [] }],
    ])('drops the like of a call re-mined %s', async (_, change) => {
      const { plugin, validate } = await startCovered();
      chain = [original];
      await validate();
      await expect(likes(alice)).resolves.toEqual([1, true]);
      const [before] = await db.dataSource.getRepository(Tx).find();

      chain = [remined(change)];
      await validate();
      await expect(likes(alice)).resolves.toEqual([0, false]);

      // A dispatch from before the fork that only now gets its turn.
      await plugin.processBatch([before], SyncDirectionEnum.Live);
      await expect(likes(alice)).resolves.toEqual([0, false]);
    });

    it('holds off a re-mine from the moment a write has checked its block', async () => {
      const { validate } = await startCovered();
      // Stops the first write after that check, before it changes any event.
      const gate = db.dataSource.createQueryRunner();
      await gate.startTransaction();
      await gate.query('LOCK TABLE timeline_like_events IN EXCLUSIVE MODE');
      chain = [original];
      const first = validate();
      await blockedWriters(1);

      chain = [remined({ log: [] })];
      const second = validate();
      await blockedWriters(2);
      await gate.commitTransaction();
      await gate.release();
      await Promise.all([first, second]);

      await expect(likes(alice)).resolves.toEqual([0, false]);
    });

    it.each([
      ['on', DEPLOYMENT],
      ['off', null],
    ])('forgets a rolled back like with the plugin %s', async (_, setting) => {
      const { validate } = await startCovered();
      const kept = call(2, bob, [like(bob)]);
      chain = [original, kept];
      await validate();

      chain = [kept];
      await (await start(setting)).validate();

      await expect(likes(alice)).resolves.toEqual([1, false]);
      await expect(stored('timeline_like_events')).resolves.toHaveLength(1);
    });
  });

  describe('backfill', () => {
    it('serves once the first range is done and continues from there', async () => {
      chain = [call(1, alice, [like(alice)])];
      const { backfill } = await start();
      await get({ ids: POST }, 503);

      await backfill();
      expect((await get({ ids: POST })).body.indexed_height).toBe(9);
      const pages = fetched().length;
      await backfill();
      expect(fetched()).toHaveLength(pages);

      chain.push(at(call(2, bob, [like(bob)]), { block_height: 11 }));
      tip = 13;
      await backfill();

      expect(fetched().at(-2)).toContain('scope=gen:10-12');
      const { body } = await get({ ids: POST, wallet: bob });
      expect(body).toMatchObject({
        indexed_height: 12,
        posts: [{ count: 2, liked: true }],
      });
    });

    it('fetches only what the shared sync has not stored in full', async () => {
      chain = [call(1, alice, [like(alice)]), call(2, bob, [like(bob)])];
      await (await start()).validate();
      await db.dataSource.query(
        `UPDATE txs SET raw = raw - 'log' WHERE hash = $1`,
        [txHash(2)],
      );
      (fetchJson as jest.Mock).mockClear();

      await (await start()).backfill();

      expect(fetched().filter((url) => url.includes('/th_'))).toEqual([
        `${MDW}/v3/transactions/${txHash(2)}`,
      ]);
      await expect(likes(bob)).resolves.toEqual([2, true]);
      const txs = await stored('txs');
      expect(txs.map((tx) => tx.raw.log.length)).toEqual([1, 1]);
    });

    const pair = [like(proxy.account), like(other.account)];
    it.each([
      ['call', call(1, payer, pair, proxy.contract)],
      ['sponsored creation', sponsoredCreation(1, pair)],
    ])('keeps both halves of a %s split over two pages', async (_, tx) => {
      chain = [tx];
      pageSize = 1;
      await (await start()).backfill();
      await get({ ids: POST }, 503);

      // Restarted in between, so the saved cursor has to be enough.
      await (await start()).backfill();

      await expect(likes(proxy.account)).resolves.toEqual([2, true]);
      await expect(likes(other.account)).resolves.toEqual([2, true]);
    });

    const logs = (scope: string, cursor = '&cursor=1') =>
      `/v3/contracts/logs?contract_id=${CONTRACT}&direction=forward&limit=100&scope=${scope}${cursor}`;
    it.each([
      ['another origin', `https://evil.example${logs('gen:8-9')}`],
      ['another range', logs('gen:1-2')],
      ['another path', logs('gen:8-9').replace('/logs', '/calls')],
      ['the same page', logs('gen:8-9', '')],
      ['no string', 7],
    ])('never saves a next page with %s', async (_, next) => {
      chain = [call(1, alice, [like(alice)])];
      const { backfill } = await start();
      (fetchJson as jest.Mock).mockResolvedValueOnce({ data: [], next });

      await expect(backfill()).rejects.toThrow();
      await expect(stored('timeline_like_coverage')).resolves.toEqual([]);

      await backfill();
      await expect(likes(alice)).resolves.toEqual([1, true]);
    });

    it('skips a transaction it can never read', async () => {
      const unreadable = call(1, bob, [like(alice)]);
      chain = [unreadable, call(2, bob, [like(bob)])];

      await (await start()).backfill();

      await expect(likes(bob)).resolves.toEqual([1, true]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(unreadable.json.hash),
      );
    });

    it('ignores rows of events that another contract emitted', async () => {
      chain = [
        sponsoredCreation(1, [
          like(alice, other.contract),
          like(proxy.account),
        ]),
        sponsoredCreation(2, [like(bob, other.contract)]),
      ];

      await (await start()).backfill();

      await expect(likes(proxy.account)).resolves.toEqual([1, true]);
    });

    const plain = call(1, alice, [like(alice)]);
    it.each([
      ['cannot be fetched', () => Promise.reject(new Error('503'))],
      [
        'comes from another block',
        async () => at(plain, { block_hash: 'mh_old' }).json,
      ],
    ])('retries when a transaction %s', async (_, answer) => {
      chain = [plain];
      const { backfill } = await start();
      let failing = true;
      (fetchJson as jest.Mock).mockImplementation(async (url: string) =>
        failing && url.includes('/th_') ? answer() : middleware(url),
      );

      await expect(backfill()).rejects.toThrow();
      await get({ ids: POST }, 503);

      failing = false;
      await backfill();
      await expect(likes(alice)).resolves.toEqual([1, true]);
    });

    it('refreshes a stored transaction that a re-mine left behind', async () => {
      chain = [call(1, alice, [like(alice)])];
      const { json } = at(chain[0], { block_hash: 'mh_old' });
      await db.dataSource
        .getRepository(Tx)
        .save(toMdwTx(camelcaseKeysDeep(json) as any));

      await (await start()).backfill();

      await expect(likes(alice)).resolves.toEqual([1, true]);
      expect((await stored('txs'))[0].block_hash).toBe('mh_a');
    });

    it.each([
      ['call', 'replace' as const, plain],
      [
        'sponsored creation',
        'add' as const,
        sponsoredCreation(1, [like(alice)]),
      ],
    ])('retries when a %s is rolled back meanwhile', async (_, write, tx) => {
      chain = [tx];
      const { backfill, store, validate } = await start();
      const original = store[write].bind(store);
      jest.spyOn(store, write).mockImplementationOnce(async (...args) => {
        chain = [];
        await validate();
        return original(...args);
      });

      await expect(backfill()).rejects.toThrow('block changed');
      await get({ ids: POST }, 503);

      await backfill();
      await expect(likes(alice)).resolves.toEqual([0, false]);
      await expect(stored('timeline_like_events')).resolves.toEqual([]);
    });
  });

  describe('GET /timeline-likes', () => {
    it('answers in the requested order, without duplicates or caching', async () => {
      const { validate } = await startCovered();
      chain = [call(1, alice, [like(alice)])];
      await validate();

      const response = await get({ ids: `7_v3,${POST},7_v3`, wallet: alice });

      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.body).toEqual({
        network: DEPLOYMENT.network,
        contract: CONTRACT,
        wallet: alice,
        indexed_height: 9,
        posts: [
          { id: '7_v3', count: 0, liked: false },
          { id: POST, count: 1, liked: true },
        ],
      });
      expect((await get({ ids: POST })).body.wallet).toBeNull();
    });

    it.each([
      ['no ids', {}],
      ['an empty id', { ids: '3_v1,,4_v2' }],
      ['an id without a version', { ids: '42' }],
      ['version zero', { ids: 'bad_v0' }],
      ['an id over 128 characters', { ids: 'a'.repeat(126) + '_v3' }],
      ['more than 50 ids', { ids: Array(51).fill('1_v3').join(',') }],
      ['repeated ids parameters', { ids: ['1_v3', '2_v3'] }],
      ['an invalid wallet', { ids: POST, wallet: 'ak_invalid' }],
      ['a contract as wallet', { ids: POST, wallet: CONTRACT }],
    ])('refuses %s', async (_, query) => {
      await startCovered();
      await get(query, 400);
    });

    it('is unavailable while syncing and where likes are disabled', async () => {
      const syncing = await get({ ids: POST }, 503);
      expect(syncing.body.message).toBe('Timeline likes are syncing');

      const disabled = await serve(new TimelineLikesStore(db.dataSource, null));
      try {
        const { body } = await request(disabled.getHttpServer())
          .get('/timeline-likes')
          .query({ ids: POST })
          .expect(503);
        expect(body.message).toBe('Timeline likes disabled');
      } finally {
        await disabled.close();
      }
    });
  });
});
