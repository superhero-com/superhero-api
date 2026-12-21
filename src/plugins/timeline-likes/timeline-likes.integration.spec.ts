import { DataSource } from 'typeorm';
import { Contract, Encoding, decode, encode, hash } from '@aeternity/aepp-sdk';
import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  findPostgresBinDir,
  PostgresHandle,
  startPostgres,
} from '@/test/reward-e2e/postgres';
import { TimelineLikes1797926401000 } from '@/migrations/1797926401000-TimelineLikes';
import { ACTIVE_NETWORK } from '@/configs/network';
import { Tx } from '../plugin.interface';
import { TimelineLikesSync, matchesLikes } from './timeline-likes-sync.service';
import { TimelineLikesStore, LikeChange } from './timeline-likes.store';
import { TimelineLikesController } from './timeline-likes.controller';
import { TimelineLikesBackfill } from './timeline-likes-backfill.service';
import aci from './TimelineLikes.aci.json';

const contract = encode(Buffer.alloc(32, 3), Encoding.ContractAddress);
const deployment = { network: ACTIVE_NETWORK.networkId, contract, height: 8 };
const viewer = encode(Buffer.alloc(32, 5), Encoding.AccountAddress);
const other = encode(Buffer.alloc(32, 6), Encoding.AccountAddress);
const topic = (value: Uint8Array) =>
  BigInt('0x' + Buffer.from(value).toString('hex')).toString();
const log = (like = true, actor = viewer) => ({
  address: contract,
  topics: [
    topic(hash(like ? 'PostLiked' : 'PostUnliked')),
    topic(decode(actor)),
    like ? '1' : '0',
  ],
  data: encode(Buffer.from('42_v3'), Encoding.ContractBytearray),
});
const entry = (id: string, logs: ReturnType<typeof log>[], result = 'ok') =>
  ({
    hash: id,
    block_height: 9,
    block_hash: 'mh_block',
    contract_id: contract,
    caller_id: viewer,
    type: 'ContractCallTx',
    raw: { type: 'ContractCallTx', returnType: result, log: logs },
  }) as Tx;

const bin = findPostgresBinDir();
(bin ? describe : describe.skip)('Timeline likes on PostgreSQL', () => {
  let pg: PostgresHandle,
    db: DataSource,
    sync: TimelineLikesSync,
    store: TimelineLikesStore,
    controller: TimelineLikesController;
  beforeAll(async () => {
    pg = await startPostgres(bin!);
    db = await new DataSource({
      type: 'postgres',
      url: pg.url,
      entities: [Tx],
      synchronize: true,
    }).initialize();
    const runner = db.createQueryRunner();
    try {
      await new TimelineLikes1797926401000().up(runner);
    } finally {
      await runner.release();
    }
    store = new TimelineLikesStore(db, deployment);
    controller = new TimelineLikesController(store);
    sync = new TimelineLikesSync(null!, store);
    jest.spyOn(sync, 'verifyDeployment').mockResolvedValue(undefined);
    const decoder = await Contract.initialize({
      aci,
      address: contract,
      onNode: { getContract: async () => ({ active: true }) } as any,
    });
    jest.spyOn(sync, 'getContract').mockResolvedValue(decoder);
  }, 30000);
  afterAll(async () => {
    await db?.destroy();
    pg?.stop();
  });
  beforeEach(async () => {
    await db.query(
      'TRUNCATE timeline_like_events,timeline_like_balances,timeline_like_coverage,txs',
    );
    await db.query(
      'INSERT INTO timeline_like_coverage(network,contract,height,ready) VALUES ($1,$2,9,true)',
      [deployment.network, contract],
    );
  });

  it('refuses an unexpected network or contract before advancing coverage and retries verification', async () => {
    await db.query('TRUNCATE timeline_like_coverage');
    const api = {
      getStatus: jest
        .fn()
        .mockResolvedValueOnce({ networkId: 'wrong' })
        .mockResolvedValue({ networkId: deployment.network }),
      getContractCode: jest.fn().mockResolvedValue({ bytecode: 'unknown' }),
    };
    const checked = new TimelineLikesSync({ sdk: { api } } as any, store);
    const catchup = new TimelineLikesBackfill(db, store, checked);
    await expect(catchup.run(10)).rejects.toThrow('network mismatch');
    expect(api.getContractCode).not.toHaveBeenCalled();
    await expect(catchup.run(10)).rejects.toThrow('bytecode');
    expect(api.getContractCode).toHaveBeenCalledWith(contract);
    await expect(controller.read('42_v3')).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('decodes MDW decimal topics, ignores non-transitions and parks incomplete receipts atomically', async () => {
    const rejected = entry('th_wrong', [log(), log(true, other)]);
    const missing = entry('th_missing', []);
    delete missing.raw.log;
    const foreign = entry('th_foreign', [
      {
        ...log(),
        address: encode(Buffer.alloc(32, 4), Encoding.ContractAddress),
      },
    ]);
    const result = await sync.processBatch([
      entry('th_noop', []),
      entry('th_revert', [log()], 'revert'),
      entry('th_error', [log()], 'error'),
      foreign,
      rejected,
      missing,
      entry('th_ok', [log()]),
    ]);
    expect(result.failed.map((f) => f.tx.hash)).toEqual([
      'th_wrong',
      'th_missing',
    ]);
    expect((await controller.read('42_v3,42_v4,42_v3', viewer)).posts).toEqual([
      { id: '42_v3', count: 1, liked: true },
      { id: '42_v4', count: 0, liked: false },
    ]);
    expect((await controller.read('42_v3')).posts[0]).toMatchObject({
      count: 1,
      liked: false,
    });
    expect((await controller.read('42_v3', other)).posts[0].liked).toBe(false);
  });

  it('handles replay, out-of-order history, nested calls, sponsored transactions and rollback', async () => {
    const add = entry('th_add', [log()]);
    const remove = entry('th_remove', [log(false)]);
    await sync.processTransaction(remove);
    await Promise.all([
      sync.processTransaction(add),
      sync.processTransaction(add),
    ]);
    expect((await controller.read('42_v3', viewer)).posts[0]).toMatchObject({
      count: 0,
      liked: false,
    });
    await store.remove(['th_remove']);
    await store.remove(['th_remove']);
    const proxy = entry('th_proxy', [
      log(true, other),
      log(false, other),
      log(true, other),
    ]);
    proxy.contract_id = encode(Buffer.alloc(32, 8), Encoding.ContractAddress);
    expect(matchesLikes(proxy, contract)).toBe(true);
    const sponsored = {
      ...proxy,
      type: 'PayingForTx',
      contract_id: undefined,
      raw: { type: 'PayingForTx', tx: { tx: proxy.raw } },
    } as Tx;
    expect(matchesLikes(sponsored, contract)).toBe(true);
    await sync.processTransaction(sponsored);
    expect((await controller.read('42_v3', other)).posts[0]).toMatchObject({
      count: 2,
      liked: true,
    });
    await store.remove(['th_proxy']);
    expect((await controller.read('42_v3', viewer)).posts[0]).toMatchObject({
      count: 1,
      liked: true,
    });
    await sync.processTransaction(remove);
    expect((await controller.read('42_v3', viewer)).posts[0].count).toBe(0);
  });

  it('checks identity, bounds, readiness and isolation', async () => {
    for (const id of [
      '42',
      '',
      'bad_v0',
      '3_v1,,4_v2',
      'a'.repeat(126) + '_v3',
      Array(51).fill('1_v3').join(','),
    ]) {
      expect(() => controller.read(id)).toThrow(BadRequestException);
    }
    expect(() => controller.read('1_v3', 'ak_invalid')).toThrow(
      BadRequestException,
    );
    const unready = new TimelineLikesStore(db, {
      ...deployment,
      network: 'other',
    });
    await expect(unready.read(['1_v3'])).rejects.toThrow(
      ServiceUnavailableException,
    );
    await expect(
      new TimelineLikesStore(db, null).read(['1_v3']),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('persists fixed-range cursors and retries failed pages before serving reads', async () => {
    await db.query('TRUNCATE timeline_like_coverage');
    const next =
      '/v3/contracts/logs?contract_id=' +
      contract +
      '&direction=forward&limit=100&scope=gen:8-9&cursor=abc';
    const response = (data: unknown) => new Response(JSON.stringify(data));
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(response({ data: [], next }))
      .mockResolvedValueOnce(response({ data: [], next }))
      .mockResolvedValueOnce(response({ data: [], next: null }));
    try {
      await new TimelineLikesBackfill(db, store, sync).run(10);
      await expect(controller.read('42_v3')).rejects.toThrow(
        ServiceUnavailableException,
      );
      const resumed = new TimelineLikesBackfill(db, store, sync);
      await expect(resumed.run(12)).rejects.toThrow(
        'Invalid timeline log page',
      );
      await resumed.run(12);
      expect(fetchMock.mock.calls[2][0]).toContain('cursor=abc');
      expect((await controller.read('42_v3')).indexed_height).toBe(9);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('recovers missed receipts, reuses stored transactions and suppresses page replay', async () => {
    const txHash = encode(Buffer.alloc(32, 9), Encoding.TxHash);
    const record = {
      height: 10,
      contract_id: contract,
      call_tx_hash: txHash,
      block_hash: 'mh_block',
    };
    const page = () =>
      new Response(JSON.stringify({ data: [record, record], next: null }));
    const receipt = {
      hash: txHash,
      block_height: 10,
      block_hash: record.block_hash,
      micro_index: 1,
      micro_time: 1700000000000,
      signatures: [],
      tx: {
        type: 'ContractCallTx',
        caller_id: viewer,
        contract_id: contract,
        return_type: 'ok',
        log: [log()],
      },
    };
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(new Response(JSON.stringify(receipt)))
      .mockResolvedValueOnce(page());
    try {
      await new TimelineLikesBackfill(db, store, sync).run(11);
      expect((await controller.read('42_v3', viewer)).posts[0]).toMatchObject({
        count: 1,
        liked: true,
      });
      await db.query('UPDATE timeline_like_coverage SET height=9');
      const replay = new TimelineLikesBackfill(db, store, sync);
      await replay.run(11);
      await replay.run(11);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await db.query('UPDATE timeline_like_coverage SET height=9');
      await db.query("UPDATE txs SET raw = raw - 'log'");
      fetchMock
        .mockResolvedValueOnce(page())
        .mockResolvedValueOnce(new Response(JSON.stringify(receipt)));
      await new TimelineLikesBackfill(db, store, sync).run(11);
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(
        (await db.getRepository(Tx).findOneByOrFail({ hash: txHash })).raw.log,
      ).toHaveLength(1);
      await db.query('UPDATE timeline_like_coverage SET height=9');
      await db.query("UPDATE txs SET block_hash = 'mh_other'");
      fetchMock.mockResolvedValueOnce(page());
      await expect(
        new TimelineLikesBackfill(db, store, sync).run(11),
      ).rejects.toThrow('block changed');
      expect((await controller.read('42_v3')).indexed_height).toBe(9);
      expect(await db.getRepository(Tx).count()).toBe(1);
      expect((await controller.read('42_v3', viewer)).posts[0].count).toBe(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('uses one statement per write batch and one read for a page of posts', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => i + '_v3');
    const rows: LikeChange[] = Array.from({ length: 20000 }, (_, i) => ({
      tx_hash: 'th_' + i,
      event_index: 0,
      post_id: ids[i % 10],
      wallet: i < 10 ? viewer : 'ak_' + Math.floor(i / 10),
      delta: 1,
    }));
    const query = jest.spyOn(db, 'query');
    try {
      for (let start = 0; start < rows.length; start += 100)
        await store.apply(rows.slice(start, start + 100));
      expect(query).toHaveBeenCalledTimes(200);
      query.mockClear();
      const result = await controller.read(ids.join(','), viewer);
      expect(query).toHaveBeenCalledTimes(1);
      expect(result.posts).toEqual(
        ids.map((id) => ({ id, count: 2000, liked: true })),
      );
    } finally {
      query.mockRestore();
    }
  }, 30000);
});
