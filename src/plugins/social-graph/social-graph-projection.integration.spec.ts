import { SocialGraphOutboxService } from './social-graph-outbox.service';
import { SocialGraphWorkerService } from './social-graph-worker.service';
import { SocialGraphPlugin } from './social-graph.plugin';
import { SocialGraphGateway } from './social-graph.gateway';
import { SocialGraphTransactionProcessorService } from './services/transaction-processor.service';
import { SyncDirectionEnum } from '@/plugins/plugin.interface';
import { PluginBatchProcessorService } from '@/mdw-sync/services/plugin-batch-processor.service';
import { SocialGraphReconcileService } from './social-graph-reconcile.service';
import { SocialGraphCatchupService } from './social-graph-catchup.service';
import { SocialGraphQueryService } from './social-graph-query.service';
import { SocialGraphSnapshotService } from './social-graph-snapshot.service';
import { SocialGraphReader, encodeGraphCursor } from './social-graph-reader';
import { DataSource } from 'typeorm';
import {
  findPostgresBinDir,
  startPostgres,
  PostgresHandle,
} from '@/test/reward-e2e/postgres';
import { SocialGraphProjection1718900000035 } from '@/migrations/1718900000035-SocialGraphProjection';
import { SocialGraphProjectionService } from './social-graph-projection.service';
const bin = findPostgresBinDir();
(bin ? describe : describe.skip)(
  'Social graph projection on real PostgreSQL',
  () => {
    let pg: PostgresHandle,
      db: DataSource,
      service: SocialGraphProjectionService;
    const scope = { network: 'ae_dev', contract: 'ct_source', generation: '1' };
    const edge = {
      from: 'ak_a',
      to: 'ak_b',
      kind: 'follow' as const,
      present: true,
    };
    const event = (transaction: string) => ({
      transaction,
      index: 0,
      height: '100',
    });
    beforeAll(async () => {
      pg = await startPostgres(bin!);
      db = new DataSource({ type: 'postgres', url: pg.url });
      await db.initialize();
      const q = db.createQueryRunner();
      try {
        await new SocialGraphProjection1718900000035().up(q);
      } finally {
        await q.release();
      }
      service = new SocialGraphProjectionService(db);
    }, 30000);
    afterAll(async () => {
      await db?.destroy();
      pg?.stop();
    });
    beforeEach(async () => {
      for (const table of [
        'outbox',
        'events',
        'edges',
        'counts',
        'dirty',
        'rates',
        'scopes',
      ])
        await db.query(`TRUNCATE social_graph_projection_${table}`);
      await db.query(
        "INSERT INTO social_graph_projection_scopes(network,contract,generation,state) VALUES('ae_dev','ct_source',1,'ready'),('ae_dev','ct_destination',1,'ready')",
      );
    });
    it('deduplicates concurrent replay and counts only actual mutations', async () => {
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () =>
          service.applyEvent(scope, event('th_one'), [edge]),
        ),
      );
      expect(outcomes.filter(Boolean)).toHaveLength(1);
      await service.applyEvent(scope, event('th_duplicate_edge'), [edge]);
      const count = await db.query(
        "SELECT followers,following FROM social_graph_projection_counts WHERE address='ak_b'",
      );
      expect(count[0]).toEqual({ followers: '1', following: '0' });
      await service.applyEvent(scope, event('th_remove'), [
        { ...edge, present: false },
      ]);
      await service.applyEvent(scope, event('th_remove_again'), [
        { ...edge, present: false },
      ]);
      expect(
        (
          await db.query(
            "SELECT followers FROM social_graph_projection_counts WHERE address='ak_b'",
          )
        )[0].followers,
      ).toBe('0');
    });
    it('registers social transactions in the shared batch path and invalidates only the affected reorg namespace', async () => {
      const graph: any = {
        isConfigured: () => true,
        getReader: () => ({ identity: scope }),
      };
      const worker: any = { requestSync: jest.fn() };
      const gateway: any = { changed: jest.fn() };
      const processor = new SocialGraphTransactionProcessorService(
        {} as any,
        worker,
      );
      const plugin = new SocialGraphPlugin(
        {} as any,
        {} as any,
        processor,
        graph,
        worker,
        db,
        gateway,
      );
      const states: any = {
        findOne: jest.fn().mockResolvedValue({ version: 1 }),
        update: jest.fn(),
      };
      const failures: any = {
        recordFailure: jest.fn(),
        clearFailures: jest.fn(),
        clearFailuresForTxs: jest.fn(),
      };
      const batches = new PluginBatchProcessorService(
        { getPlugins: () => [plugin] } as any,
        failures,
        states,
      );
      const tx: any = {
        hash: 'th_live',
        contract_id: scope.contract,
        block_height: 100,
        block_hash: 'mh_one',
      };
      expect(batches.isRelevantTransaction(tx)).toBe(true);
      expect(
        batches.isRelevantTransaction({ ...tx, contract_id: 'ct_other' }),
      ).toBe(false);
      for (const direction of [
        SyncDirectionEnum.Live,
        SyncDirectionEnum.Backward,
        SyncDirectionEnum.Reorg,
      ])
        await batches.processBatch([tx], direction);
      expect(worker.requestSync).toHaveBeenCalledTimes(3);
      expect(worker.requestSync).toHaveBeenCalledWith({
        hash: 'mh_one',
        height: 100,
      });
      expect(failures.recordFailure).not.toHaveBeenCalled();
      await service.applyEvent(scope, event(tx.hash), [edge]);
      const other = { ...scope, contract: 'ct_destination' };
      await service.applyEvent(other, event(tx.hash), [edge]);
      await batches.handleReorg([tx.hash]);
      const queries = new SocialGraphQueryService(db);
      await expect(
        queries.ready(scope.network, scope.contract),
      ).rejects.toThrow('not ready');
      expect(await queries.ready(other.network, other.contract)).toEqual(other);
      expect(gateway.changed).toHaveBeenCalledWith(scope);
      expect(worker.requestSync).toHaveBeenCalledTimes(4);
    });
    it('commits same-height follow/unfollow microblocks and resumes a closed generation without replay', async () => {
      await db.query(
        "UPDATE social_graph_projection_scopes SET snapshot_hash='kh_start',snapshot_height=100,synced_hash='kh_start',synced_height=100 WHERE contract=$1",
        [scope.contract],
      );
      const catchup = new SocialGraphCatchupService(db, service);
      const queries = new SocialGraphQueryService(db);
      for (const [hash, txHash, present, followers] of [
        ['mh_one', 'th_follow', true, '1'],
        ['mh_two', 'th_unfollow', false, '0'],
      ] as const) {
        await catchup.begin(scope, { hash, height: '100' }, 'first');
        await catchup.applyPage(scope, {
          expectedCursor: 'first',
          nextCursor: null,
          transactions: [
            {
              hash: txHash,
              height: '100',
              position: present ? '1' : '2',
              events: [{ index: 0, changes: [{ ...edge, present }] }],
            },
          ],
        });
        expect(await queries.counts(scope, 'ak_b')).toMatchObject({
          followers,
          completed_height: '100',
          completed_hash: hash,
        });
      }
      await catchup.begin(scope, { hash: 'kh_end', height: '101' }, 'first');
      await catchup.applyPage(scope, {
        expectedCursor: 'first',
        nextCursor: null,
        transactions: [],
      });
      expect(await queries.counts(scope, 'ak_b')).toMatchObject({
        followers: '0',
        completed_hash: 'kh_end',
      });
      expect(
        await db.query('SELECT * FROM social_graph_projection_events'),
      ).toHaveLength(2);
    });
    it('broadcasts committed graph invalidations to every replica and releases LISTEN connections', async () => {
      const graph: any = {
        isConfigured: () => true,
        getReader: () => ({
          identity: { network: scope.network, contract: scope.contract },
        }),
      };
      const first = new SocialGraphGateway(db, graph),
        second = new SocialGraphGateway(db, graph);
      const emitA = jest.fn(),
        emitB = jest.fn();
      first.server = { emit: emitA } as any;
      second.server = { emit: emitB } as any;
      try {
        await first.onApplicationBootstrap();
        await second.onApplicationBootstrap();
        emitA.mockClear();
        emitB.mockClear();
        await first.changed(scope, ['ak_a', 'ak_b']);
        for (
          let attempt = 0;
          attempt < 500 &&
          (!emitA.mock.calls.length || !emitB.mock.calls.length);
          attempt++
        )
          await new Promise((resolve) => setTimeout(resolve, 10));
        const payload = { ...scope, accounts: ['ak_a', 'ak_b'] };
        expect(emitA).toHaveBeenCalledWith('social-graph-updated', payload);
        expect(emitB).toHaveBeenCalledWith('social-graph-updated', payload);
        emitA.mockClear();
        emitB.mockClear();
        await first.changed({ ...scope, contract: 'ct_other' });
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(emitA).not.toHaveBeenCalled();
        expect(emitB).not.toHaveBeenCalled();
      } finally {
        await first.onModuleDestroy();
        await second.onModuleDestroy();
      }
      emitA.mockClear();
      emitB.mockClear();
      await first.changed(scope);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(emitA).not.toHaveBeenCalled();
      expect(emitB).not.toHaveBeenCalled();
    });
    it('keeps source and destination independent and preserves deletion activity', async () => {
      await service.applyEvent(scope, event('th_one'), [edge]);
      await service.applyEvent(
        { ...scope, contract: 'ct_destination' },
        event('th_one'),
        [edge],
      );
      const pending = await service.pending(scope);
      await service.applyEvent(scope, event('th_remove'), [
        { ...edge, present: false },
      ]);
      await service.acknowledge(scope, pending[0].address, pending[0].revision);
      expect(await service.pending(scope)).toHaveLength(2);
      expect(
        (
          await db.query(
            "SELECT COUNT(*)::text AS n FROM social_graph_projection_edges WHERE contract='ct_destination'",
          )
        )[0].n,
      ).toBe('1');
    });
    it('rolls back all earlier mutations and replay identity when a batch fails', async () => {
      await expect(
        service.applyEvent(scope, event('th_bad'), [
          edge,
          { ...edge, kind: 'invalid' as any },
        ]),
      ).rejects.toThrow();
      expect(
        (await db.query('SELECT * FROM social_graph_projection_edges')).length,
      ).toBe(0);
      expect(
        (await db.query('SELECT * FROM social_graph_projection_events')).length,
      ).toBe(0);
      expect(
        (await db.query('SELECT * FROM social_graph_projection_counts')).length,
      ).toBe(0);
    });
    it('fails closed during a reorg rebuild and bounds the reconciliation queue', async () => {
      await service.invalidateAfterReorg(scope);
      await expect(
        service.applyEvent(scope, event('th_one'), [edge]),
      ).rejects.toThrow('not ready');
      await expect(service.pending(scope, 101)).rejects.toThrow('limit');
    });
    it('resumes empty sparse snapshot pages atomically without producing follow events', async () => {
      const target = { ...scope, generation: '2' };
      const identity = { network: scope.network, contract: scope.contract };
      const reader: any = {
        identity,
        assertCanonical: jest.fn().mockResolvedValue(undefined),
        policy: async () => ({
          block_hash: 'kh_abc',
          height: '100',
          importing: false,
        }),
        page: jest
          .fn()
          .mockResolvedValueOnce({
            ...identity,
            block_hash: 'kh_abc',
            items: [],
            end_cursor: '103',
            next_cursor: encodeGraphCursor({
              ...identity,
              contract: identity.contract as any,
              version: 2,
              direction: 'export',
              account: '',
              top: 'kh_abc',
              offset: '100',
            }),
          })
          .mockResolvedValueOnce({
            ...identity,
            block_hash: 'kh_abc',
            items: [{ Follow: ['ak_a', 'ak_b'] }, { Rate: ['ak_a', '99'] }],
            end_cursor: '103',
            next_cursor: null,
          }),
      };
      const importer = new SocialGraphSnapshotService(db, service);
      await importer.begin(target, reader);
      expect(await importer.step(target, reader)).toBe(false);
      const resumed = new SocialGraphSnapshotService(db, service);
      expect(await resumed.step(target, reader)).toBe(true);
      const state = (
        await db.query(
          'SELECT state,export_cursor::text FROM social_graph_projection_scopes WHERE generation=2',
        )
      )[0];
      expect(state).toEqual({ state: 'catching-up', export_cursor: '103' });
      expect(
        await db.query('SELECT * FROM social_graph_projection_events'),
      ).toHaveLength(0);
      expect(
        (
          await db.query(
            "SELECT followers::text FROM social_graph_projection_counts WHERE generation=2 AND address='ak_b'",
          )
        )[0].followers,
      ).toBe('1');
      expect(
        await service.applyEvent(target, event('before-snapshot'), [
          { ...edge, present: false },
        ]),
      ).toBe(true);
      expect(
        await service.applyEvent(
          target,
          { ...event('old-source'), height: '99' },
          [edge],
        ),
      ).toBe(false);
      expect(
        await db.query(
          'SELECT * FROM social_graph_projection_edges WHERE generation=2',
        ),
      ).toHaveLength(0);
    });
    it('does not advance snapshot checkpoints or retain edges on a malformed page or reorg', async () => {
      const target = { ...scope, generation: '2' };
      const identity = { network: scope.network, contract: scope.contract };
      const reader: any = {
        identity,
        assertCanonical: jest.fn().mockResolvedValue(undefined),
        policy: async () => ({
          block_hash: 'kh_abc',
          height: '100',
          importing: false,
        }),
        page: async () => ({
          ...identity,
          block_hash: 'kh_abc',
          items: [{ Follow: ['ak_a', 'ak_b'] }, { Rate: ['ak_a', '-1'] }],
          end_cursor: '2',
          next_cursor: null,
        }),
      };
      const importer = new SocialGraphSnapshotService(db, service);
      await importer.begin(target, reader);
      await expect(importer.step(target, reader)).rejects.toThrow('integer');
      expect(
        await db.query(
          'SELECT * FROM social_graph_projection_edges WHERE generation=2',
        ),
      ).toHaveLength(0);
      expect(
        (
          await db.query(
            'SELECT export_cursor::text FROM social_graph_projection_scopes WHERE generation=2',
          )
        )[0].export_cursor,
      ).toBe('0');
      reader.assertCanonical.mockRejectedValue(
        new Error('Snapshot is no longer canonical'),
      );
      await expect(importer.step(target, reader)).rejects.toThrow('canonical');
    });
    it.each([
      ['9', '10'],
      ['99', '100'],
      ['9007199254740992', '9007199254740993'],
    ])(
      'selects numeric generation %s -> %s for status, counts and lists',
      async (older, newer) => {
        const queries = new SocialGraphQueryService(db);
        await db.query(
          `INSERT INTO social_graph_projection_scopes(network,contract,generation,state)
        VALUES($1,$2,$3,'rebuilding'),($1,$2,$4,'ready'),($1,'ct_other',9223372036854775807,'ready')`,
          [scope.network, scope.contract, older, newer],
        );
        const current = { ...scope, generation: newer };
        await service.applyEvent(current, event('th_current'), [edge]);
        expect(await queries.ready(scope.network, scope.contract)).toEqual(
          current,
        );
        expect(
          await queries.status(scope.network, scope.contract),
        ).toMatchObject({ generation: newer, state: 'ready' });
        expect(await queries.counts(current, edge.to)).toMatchObject({
          generation: newer,
          followers: '1',
        });
        expect(
          (await queries.connections(current, edge.to, 'followers', 10))
            .addresses,
        ).toEqual([edge.from]);
        // The newest generation must still control availability when it is rebuilding.
        await db.query(
          `UPDATE social_graph_projection_scopes SET state=CASE WHEN generation=$3 THEN 'rebuilding' ELSE 'ready' END WHERE network=$1 AND contract=$2`,
          [scope.network, scope.contract, newer],
        );
        expect(
          await queries.status(scope.network, scope.contract),
        ).toMatchObject({ generation: newer, state: 'rebuilding' });
        await expect(
          queries.ready(scope.network, scope.contract),
        ).rejects.toThrow('not ready');
        await expect(
          queries.counts({ ...scope, generation: older }, edge.to),
        ).rejects.toThrow('not ready');
      },
    );
    it('selects only current follows of the account for the posts filter', async () => {
      const queries = new SocialGraphQueryService(db);
      await service.applyEvent(scope, event('following-1'), [
        edge,
        { ...edge, to: 'ak_c' },
        { ...edge, to: 'ak_d', kind: 'block' },
        { ...edge, from: 'ak_e', to: 'ak_a' },
      ]);
      await service.applyEvent(scope, event('following-2'), [
        { ...edge, present: false },
      ]);
      await service.applyEvent(
        { ...scope, contract: 'ct_destination' },
        event('following-3'),
        [{ ...edge, to: 'ak_f' }],
      );
      const { sql, params } = queries.followingSubquery(
        await queries.ready(scope.network, scope.contract),
        'ak_a',
      );
      const rows = await db.query(
        ...db.driver.escapeQueryWithParameters(sql, params),
      );
      expect(rows.map((row) => row.to_address)).toEqual(['ak_c']);
      expect(() => queries.followingSubquery(scope, 'ak_a OR 1=1')).toThrow(
        'Invalid account',
      );
    });
    it('serves scoped keyset pages and fails closed after generation cutover', async () => {
      const queries = new SocialGraphQueryService(db);
      await service.applyEvent(scope, event('page-1'), [
        edge,
        { ...edge, from: 'ak_c' },
      ]);
      const ready = await queries.ready(scope.network, scope.contract);
      const first = await queries.connections(ready, 'ak_b', 'followers', 1);
      expect(first.addresses).toEqual(['ak_c']);
      expect(first.next_cursor).not.toBeNull();
      const last = await queries.connections(
        ready,
        'ak_b',
        'followers',
        1,
        first.next_cursor,
      );
      expect(last.addresses).toEqual(['ak_a']);
      expect(last.next_cursor).toBeNull();
      expect((await queries.counts(ready, 'ak_b')).followers).toBe('2');
      const tooLarge = JSON.parse(
        Buffer.from(first.next_cursor!, 'base64url').toString(),
      );
      tooLarge.before = '9223372036854775808';
      await expect(
        queries.connections(
          ready,
          'ak_b',
          'followers',
          1,
          Buffer.from(JSON.stringify(tooLarge)).toString('base64url'),
        ),
      ).rejects.toThrow('cursor');
      await expect(
        queries.connections(
          { ...ready, contract: 'ct_destination' },
          'ak_b',
          'followers',
          1,
          first.next_cursor,
        ),
      ).rejects.toThrow('cursor');
      await db.query(
        "INSERT INTO social_graph_projection_scopes(network,contract,generation,state) VALUES('ae_dev','ct_source',2,'importing')",
      );
      await expect(
        queries.ready(scope.network, scope.contract),
      ).rejects.toThrow('not ready');
      await expect(queries.counts(ready, 'ak_b')).rejects.toThrow('not ready');
      await expect(
        queries.connections(ready, 'ak_b', 'followers', 1),
      ).rejects.toThrow('not ready');
      await service.invalidateAfterReorg(scope);
      await expect(queries.counts(ready, 'ak_b')).rejects.toThrow('not ready');
    });
    it('pages only unblocked mutual follows with their linked Nostr keys', async () => {
      const hex = 'ab'.repeat(32);
      await db.query(
        "CREATE TABLE accounts(address text PRIMARY KEY, links jsonb NOT NULL DEFAULT '{}')",
      );
      try {
        await db.query(
          `INSERT INTO accounts(address,links) VALUES
          ('ak_b',$1),('ak_d','{"nostr":"not-a-key"}')`,
          [{ nostr: hex.toUpperCase() }],
        );
        const follow = (from: string, to: string) => ({
          ...edge,
          from,
          to,
        });
        await service.applyEvent(scope, event('mutual-1'), [
          ...['ak_b', 'ak_c', 'ak_d', 'ak_e', 'ak_g', 'ak_h'].map((to) =>
            follow('ak_a', to),
          ),
          ...['ak_b', 'ak_c', 'ak_d', 'ak_f', 'ak_g', 'ak_h'].map((from) =>
            follow(from, 'ak_a'),
          ),
          { ...follow('ak_g', 'ak_a'), kind: 'block' as const },
          { ...follow('ak_a', 'ak_h'), kind: 'block' as const },
        ]);
        await service.applyEvent(scope, event('mutual-2'), [
          { ...follow('ak_c', 'ak_a'), present: false },
        ]);
        await service.applyEvent(
          { ...scope, contract: 'ct_destination' },
          event('mutual-3'),
          [follow('ak_a', 'ak_e'), follow('ak_e', 'ak_a')],
        );
        const queries = new SocialGraphQueryService(db);
        const ready = await queries.ready(scope.network, scope.contract);
        const first = await queries.mutual(ready, 'ak_a', 1);
        expect(first.friends).toEqual([
          { address: 'ak_d', nostr_pubkey: null },
        ]);
        const last = await queries.mutual(ready, 'ak_a', 1, first.next_cursor!);
        expect(last.friends).toEqual([{ address: 'ak_b', nostr_pubkey: hex }]);
        expect(last.next_cursor).toBeNull();
        expect((await queries.mutual(ready, 'ak_b', 10)).friends).toEqual([
          { address: 'ak_a', nostr_pubkey: null },
        ]);
        const followers = await queries.connections(
          ready,
          'ak_a',
          'followers',
          1,
        );
        for (const [account, cursor] of [
          ['ak_b', first.next_cursor!],
          ['ak_a', followers.next_cursor!],
        ])
          await expect(
            queries.mutual(ready, account, 1, cursor),
          ).rejects.toThrow('cursor');
        await expect(queries.mutual(ready, 'ak_a', 101)).rejects.toThrow(
          'Invalid page request',
        );
        await expect(queries.mutual(ready, 'ak_a OR 1=1', 1)).rejects.toThrow(
          'Invalid account',
        );
      } finally {
        await db.query('DROP TABLE accounts');
      }
    });
    it('resumes ordered catch-up and exposes only completed key-block windows', async () => {
      await db.query(
        "UPDATE social_graph_projection_scopes SET snapshot_height=100,snapshot_hash='kh_start'",
      );
      const sync = new SocialGraphCatchupService(db, service);
      await sync.begin(scope, { hash: 'kh_end', height: '102' }, 'page1');
      const queries = new SocialGraphQueryService(db);
      await expect(
        queries.ready(scope.network, scope.contract),
      ).rejects.toThrow('not ready');
      expect(
        await sync.applyPage(scope, {
          expectedCursor: 'page1',
          nextCursor: 'page2',
          transactions: [
            {
              hash: 'th_add',
              height: '100',
              position: '500',
              events: [{ index: 0, changes: [edge], followAccount: edge.from }],
            },
          ],
        }),
      ).toBe(false);
      const resumed = new SocialGraphCatchupService(db, service);
      await expect(
        resumed.applyPage(scope, {
          expectedCursor: 'page1',
          nextCursor: null,
          transactions: [],
        }),
      ).rejects.toThrow('checkpoint');
      expect(
        await resumed.applyPage(scope, {
          expectedCursor: 'page2',
          nextCursor: null,
          transactions: [
            {
              hash: 'th_remove',
              height: '101',
              position: '501',
              events: [{ index: 0, changes: [{ ...edge, present: false }] }],
            },
          ],
        }),
      ).toBe(true);
      const ready = await queries.ready(scope.network, scope.contract);
      expect((await queries.counts(ready, edge.to)).followers).toBe('0');
      expect(
        (
          await db.query(
            "SELECT synced_height,synced_hash FROM social_graph_projection_scopes WHERE contract='ct_source'",
          )
        )[0],
      ).toEqual({ synced_height: '102', synced_hash: 'kh_end' });
      expect(
        (
          await db.query(
            'SELECT last_follow_height::text FROM social_graph_projection_rates',
          )
        )[0].last_follow_height,
      ).toBe('100');
    });
    it('rolls back an entire unordered sync page and rejects cross-page regression', async () => {
      await db.query(
        'UPDATE social_graph_projection_scopes SET snapshot_height=100',
      );
      const sync = new SocialGraphCatchupService(db, service);
      await sync.begin(scope, { hash: 'kh_end', height: '103' }, 'page1');
      const tx = {
        hash: 'th_one',
        height: '101',
        position: '500',
        events: [{ index: 0, changes: [edge] }],
      };
      await expect(
        sync.applyPage(scope, {
          expectedCursor: 'page1',
          nextCursor: null,
          transactions: [tx, { ...tx, hash: 'th_two', position: '499' }],
        }),
      ).rejects.toThrow('Unordered');
      expect(
        await db.query('SELECT * FROM social_graph_projection_edges'),
      ).toHaveLength(0);
      expect(
        await db.query('SELECT * FROM social_graph_projection_events'),
      ).toHaveLength(0);
      await sync.applyPage(scope, {
        expectedCursor: 'page1',
        nextCursor: 'page2',
        transactions: [tx],
      });
      await expect(
        sync.applyPage(scope, {
          expectedCursor: 'page2',
          nextCursor: null,
          transactions: [
            { ...tx, hash: 'th_two', position: '501', height: '100' },
          ],
        }),
      ).rejects.toThrow('Unordered');
      await expect(
        sync.applyPage(scope, {
          expectedCursor: 'page2',
          nextCursor: null,
          transactions: [
            { ...tx, hash: 'th_two', position: '501', height: '103' },
          ],
        }),
      ).rejects.toThrow('out-of-window');
      expect(
        (
          await db.query(
            "SELECT sync_cursor FROM social_graph_projection_scopes WHERE contract='ct_source'",
          )
        )[0].sync_cursor,
      ).toBe('page2');
    });
    it('rejects a stalled continuation and completes an empty final page', async () => {
      await db.query(
        'UPDATE social_graph_projection_scopes SET snapshot_height=100',
      );
      const sync = new SocialGraphCatchupService(db, service);
      await sync.begin(scope, { hash: 'kh_end', height: '101' }, 'page1');
      await expect(
        sync.applyPage(scope, {
          expectedCursor: 'page1',
          nextCursor: 'page1',
          transactions: [],
        }),
      ).rejects.toThrow('page');
      expect(
        await sync.applyPage(scope, {
          expectedCursor: 'page1',
          nextCursor: null,
          transactions: [],
        }),
      ).toBe(true);
    });
    it('reconciles deleted accounts at the pinned watermark and fails closed on drift', async () => {
      await service.applyEvent(scope, event('th_add'), [edge]);
      await service.applyEvent(scope, event('th_remove'), [
        { ...edge, present: false },
      ]);
      await db.query(
        "UPDATE social_graph_projection_scopes SET synced_hash='kh_pinned',synced_height=101",
      );
      const reader: any = {
        identity: scope,
        assertCanonical: jest.fn().mockResolvedValue(undefined),
        countsAt: jest
          .fn()
          .mockResolvedValue({ followers: '0', following: '0', blocked: '0' }),
      };
      const reconcile = new SocialGraphReconcileService(db, service);
      expect(await reconcile.step(scope, reader, 1)).toBe(1);
      expect(reader.countsAt).toHaveBeenCalledWith('ak_a', 'kh_pinned');
      expect(await service.pending(scope)).toHaveLength(1);
      reader.countsAt.mockResolvedValue({
        followers: '1',
        following: '0',
        blocked: '0',
      });
      await expect(reconcile.step(scope, reader)).rejects.toThrow('drift');
      expect(await service.pending(scope)).toHaveLength(1);
      await expect(
        new SocialGraphQueryService(db).ready(scope.network, scope.contract),
      ).rejects.toThrow('not ready');
    });
    it('does not acknowledge reconciliation when activity changes during the chain read', async () => {
      await service.applyEvent(scope, event('th_add'), [edge]);
      await db.query(
        "UPDATE social_graph_projection_scopes SET synced_hash='kh_pinned',synced_height=101",
      );
      const reader: any = {
        identity: scope,
        assertCanonical: jest.fn().mockResolvedValue(undefined),
        countsAt: async () => {
          await service.applyEvent(scope, event('th_remove'), [
            { ...edge, present: false },
          ]);
          return { followers: '0', following: '1', blocked: '0' };
        },
      };
      expect(
        await new SocialGraphReconcileService(db, service).step(
          scope,
          reader,
          1,
        ),
      ).toBe(0);
      expect(await service.pending(scope)).toHaveLength(2);
    });
    it('defers reconciliation while a live transaction prefix is being applied', async () => {
      await db.query(
        "UPDATE social_graph_projection_scopes SET synced_height=100,synced_hash='kh_start',sync_end_height=101,sync_end_hash='kh_end'",
      );
      await service.applyEvent(scope, event('prefix-follow'), [edge]);
      const reader: any = {
        identity: scope,
        assertCanonical: jest.fn(),
        countsAt: jest.fn(),
      };
      const reconcile = new SocialGraphReconcileService(db, service);
      expect(await reconcile.step(scope, reader)).toBe(0);
      expect(reader.countsAt).not.toHaveBeenCalled();
      expect(await service.pending(scope)).toHaveLength(2);
      expect(
        (await new SocialGraphQueryService(db).counts(scope, 'ak_b')).followers,
      ).toBe('1');
    });
    it('discards a connection after advisory unlock failure and permits subsequent worker passes', async () => {
      const previous = process.env.SOCIAL_GRAPH_WORKER_ENABLED;
      process.env.SOCIAL_GRAPH_WORKER_ENABLED = 'true';
      const runner = db.createQueryRunner();
      const query = runner.query.bind(runner);
      const spy = jest
        .spyOn(runner, 'query')
        .mockImplementation(async (sql: string, ...args: any[]) => {
          if (sql.includes('pg_advisory_unlock'))
            throw new Error('simulated unlock failure');
          return query(sql, ...args);
        });
      const factory = jest
        .spyOn(db, 'createQueryRunner')
        .mockReturnValueOnce(runner);
      const reader = {
        identity: scope,
        verifyIdentity: jest.fn(),
        assertCanonical: jest
          .fn()
          .mockRejectedValue(new Error('simulated RPC outage')),
      };
      const worker = new SocialGraphWorkerService(
        db,
        {
          isConfigured: () => true,
          getNode: () => ({}),
          getReader: () => reader,
        } as any,
        {} as any,
        {} as any,
        {} as any,
        service,
        {} as any,
        {} as any,
        { changed: jest.fn() } as any,
      );
      try {
        await worker.tick();
        factory.mockRestore();
        spy.mockRestore();
        const probe = db.createQueryRunner();
        try {
          expect(
            (
              await probe.query(
                'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',
                [`social-graph:${scope.network}:${scope.contract}`],
              )
            )[0].locked,
          ).toBe(true);
        } finally {
          await probe.query('SELECT pg_advisory_unlock_all()');
          await probe.release();
        }
        await worker.tick();
        expect(reader.verifyIdentity).toHaveBeenCalledTimes(2);
      } finally {
        factory.mockRestore();
        spy.mockRestore();
        if (previous === undefined)
          delete process.env.SOCIAL_GRAPH_WORKER_ENABLED;
        else process.env.SOCIAL_GRAPH_WORKER_ENABLED = previous;
      }
    });
    it('runs a restartable worker into the open generation without waiting for a key block, then rebuilds after reorg', async () => {
      const previous = process.env.SOCIAL_GRAPH_WORKER_ENABLED;
      process.env.SOCIAL_GRAPH_WORKER_ENABLED = 'true';
      try {
        await db.query('TRUNCATE social_graph_projection_scopes');
        const reader: any = {
          identity: { network: scope.network, contract: scope.contract },
          verifyIdentity: jest.fn().mockResolvedValue(undefined),
          assertCanonical: jest.fn().mockResolvedValue(undefined),
          policy: jest.fn().mockResolvedValue({
            height: '100',
            block_hash: 'kh_start',
            importing: false,
          }),
          page: jest.fn().mockResolvedValue({
            network: scope.network,
            contract: scope.contract,
            block_hash: 'kh_start',
            items: [{ Follow: ['ak_a', 'ak_b'] }],
            next_cursor: null,
            end_cursor: '1',
          }),
          decodeLogs: jest.fn().mockResolvedValue([
            {
              index: 0,
              name: 'Unfollowed',
              changes: [{ ...edge, present: false }],
            },
          ]),
          countsAt: jest.fn().mockResolvedValue({
            followers: '0',
            following: '0',
            blocked: '0',
          }),
        };
        const node: any = {
          getTopHeader: jest
            .fn()
            .mockResolvedValue({ hash: 'mh_one', height: 100 }),
          getKeyBlockByHeight: jest.fn().mockResolvedValue({
            hash: 'kh_end',
            height: 101,
            prevKeyHash: 'kh_start',
            prevHash: 'mh_one',
          }),
          getGenerationByHeight: jest.fn().mockResolvedValue({
            keyBlock: { hash: 'kh_start' },
            microBlocks: ['mh_one'],
          }),
          getMicroBlockHeaderByHash: jest.fn().mockResolvedValue({
            height: 100,
            prevHash: 'kh_start',
            prevKeyHash: 'kh_start',
          }),
          getMicroBlockTransactionsCountByHash: jest
            .fn()
            .mockResolvedValue({ count: 1 }),
          getMicroBlockTransactionByHashAndIndex: jest.fn().mockResolvedValue({
            hash: 'th_worker',
            blockHeight: 100,
            blockHash: 'mh_one',
            tx: { type: 'ContractCallTx' },
          }),
          getTransactionInfoByHash: jest
            .fn()
            .mockResolvedValue({ callInfo: { returnType: 'ok', log: [] } }),
          // Asked only after the reorg below, which sent th_worker back to the mempool.
          getTransactionByHash: jest
            .fn()
            .mockResolvedValue({ blockHash: 'none', blockHeight: -1 }),
        };
        const make = () =>
          new SocialGraphWorkerService(
            db,
            {
              isConfigured: () => true,
              getNode: () => node,
              getReader: () => reader,
            } as any,
            new SocialGraphSnapshotService(db, service),
            new SocialGraphCatchupService(db, service),
            new SocialGraphReconcileService(db, service),
            service,
            new SocialGraphOutboxService(db, {
              emitAsync: async () => [true],
            } as any),
            {} as any,
            { changed: jest.fn() } as any,
          );
        await make().tick(); // creates pinned snapshot
        await make().tick(); // completes one snapshot page
        reader.policy.mockResolvedValue({
          height: '102',
          block_hash: 'kh_tip',
          importing: false,
        });
        await make().tick(); // opens this height's microblock window
        await make().tick(); // applies transaction and final checkpoint
        const queries = new SocialGraphQueryService(db);
        const ready = await queries.ready(scope.network, scope.contract);
        expect(await queries.counts(ready, 'ak_b')).toMatchObject({
          followers: '0',
          completed_height: '100',
          completed_hash: 'mh_one',
        });
        // Reconnecting/restarting at the same tip does not replay the deletion.
        await make().tick();
        expect(
          await db.query('SELECT * FROM social_graph_projection_events'),
        ).toHaveLength(1);
        // A held session lock prevents another application instance from doing work.
        const lock = db.createQueryRunner();
        await lock.connect();
        try {
          await lock.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [
            `social-graph:${scope.network}:${scope.contract}`,
          ]);
          reader.policy.mockClear();
          await make().tick();
          expect(reader.policy).not.toHaveBeenCalled();
        } finally {
          await lock.query('SELECT pg_advisory_unlock_all()');
          await lock.release();
        }
        reader.assertCanonical.mockRejectedValue(
          new Error('Snapshot is no longer canonical'),
        );
        await make().tick();
        await expect(
          queries.ready(scope.network, scope.contract),
        ).rejects.toThrow('not ready');
        reader.assertCanonical.mockResolvedValue(undefined);
        await make().tick();
        expect(
          await db.query(
            'SELECT generation,state FROM social_graph_projection_scopes ORDER BY generation',
          ),
        ).toEqual([
          { generation: '1', state: 'rebuilding' },
          { generation: '2', state: 'importing' },
        ]);
      } finally {
        if (previous === undefined)
          delete process.env.SOCIAL_GRAPH_WORKER_ENABLED;
        else process.env.SOCIAL_GRAPH_WORKER_ENABLED = previous;
      }
    });
    describe('when the chain drops micro blocks', () => {
      const previous = process.env.SOCIAL_GRAPH_WORKER_ENABLED;
      let generation: { key: string; micros: string[] };
      let top: { hash: string; height: number };
      let headers: Record<string, { prevHash: string; prevKeyHash: string }>;
      let txCounts: Record<string, number>;
      let follows: string[];
      let changed: jest.Mock;
      let assertCanonical: jest.SpyInstance;
      let node: any;
      let reader: any;
      let worker: SocialGraphWorkerService;

      const checkpoint = async () =>
        (
          await db.query(
            `SELECT generation,state,synced_hash,sync_end_hash FROM social_graph_projection_scopes
            WHERE contract=$1 ORDER BY generation DESC LIMIT 1`,
            [scope.contract],
          )
        )[0];
      const runUntilIdle = async () => {
        for (let pass = 0; pass < 20; pass++)
          if ((await worker.tick()) === 'idle') return;
        throw new Error('Worker never became idle');
      };
      const closeOn = (micros: string[]) => {
        generation.micros = micros;
        top = { hash: 'kh_101', height: 101 };
      };

      beforeEach(async () => {
        process.env.SOCIAL_GRAPH_WORKER_ENABLED = 'true';
        await db.query(
          `UPDATE social_graph_projection_scopes SET snapshot_hash='kh_100',snapshot_height=100,
          synced_hash='kh_100',synced_height=100,notify_from_height=100 WHERE contract=$1`,
          [scope.contract],
        );
        generation = { key: 'kh_100', micros: ['mh_1', 'mh_2', 'mh_3'] };
        top = { hash: 'mh_3', height: 100 };
        headers = Object.fromEntries(
          ['kh_100', 'mh_1', 'mh_2'].map((prevHash, index) => [
            `mh_${index + 1}`,
            { prevHash, prevKeyHash: 'kh_100' },
          ]),
        );
        txCounts = {};
        follows = [];
        const key = (height: number) =>
          height === 100
            ? { hash: generation.key, height }
            : {
                hash: 'kh_101',
                height,
                prevKeyHash: generation.key,
                prevHash: generation.micros.at(-1) ?? generation.key,
              };
        node = {
          getTopHeader: async () => top,
          getKeyBlockByHeight: async (height: number) => key(height),
          getGenerationByHeight: async (height: number) => ({
            keyBlock: key(height),
            microBlocks: height === 100 ? generation.micros : [],
          }),
          getMicroBlockHeaderByHash: async (hash: string) => {
            if (!headers[hash])
              throw Object.assign(new Error('Block not found'), {
                statusCode: 404,
              });
            return { height: 100, ...headers[hash] };
          },
          getMicroBlockTransactionsCountByHash: async (hash: string) => ({
            count: txCounts[hash] ?? 1,
          }),
          getMicroBlockTransactionByHashAndIndex: async (
            blockHash: string,
            index: number,
          ) => {
            const hash = `${blockHash}/${index}`;
            return {
              hash,
              blockHash,
              blockHeight: 100,
              tx: {
                type: follows.includes(hash) ? 'ContractCallTx' : 'SpendTx',
              },
            };
          },
          getTransactionInfoByHash: async () => ({
            callInfo: { returnType: 'ok', log: [] },
          }),
          // A transaction from a dropped block is back in the mempool.
          getTransactionByHash: async (hash: string) => {
            const blockHash = hash.split('/')[0];
            return generation.micros.includes(blockHash)
              ? { hash, blockHash, blockHeight: 100 }
              : { hash, blockHash: 'none', blockHeight: -1 };
          },
        };
        reader = new SocialGraphReader(node, scope as any);
        reader.verifyIdentity = async () => undefined;
        reader.decodeLogs = async () => [
          { index: 0, name: 'Followed', changes: [edge] },
        ];
        reader.countsAt = async (address: string) => ({
          followers: address === edge.to ? '1' : '0',
          following: address === edge.from ? '1' : '0',
          blocked: '0',
        });
        assertCanonical = jest.spyOn(reader, 'assertCanonical');
        changed = jest.fn();
        worker = new SocialGraphWorkerService(
          db,
          {
            isConfigured: () => true,
            getNode: () => node,
            getReader: () => reader,
          } as any,
          new SocialGraphSnapshotService(db, service),
          new SocialGraphCatchupService(db, service),
          new SocialGraphReconcileService(db, service),
          service,
          new SocialGraphOutboxService(db, {
            emitAsync: async () => [true],
          } as any),
          {} as any,
          { changed } as any,
        );
      });
      afterEach(() => {
        if (previous === undefined)
          delete process.env.SOCIAL_GRAPH_WORKER_ENABLED;
        else process.env.SOCIAL_GRAPH_WORKER_ENABLED = previous;
      });

      it('continues from the surviving parent when no event is at stake', async () => {
        await runUntilIdle();
        expect(await checkpoint()).toMatchObject({ synced_hash: 'mh_3' });
        expect(assertCanonical).toHaveBeenLastCalledWith('mh_3', '100');
        closeOn(['mh_1']);
        await expect(worker.tick()).resolves.toBe('progress');
        expect(await checkpoint()).toEqual({
          generation: '1',
          state: 'ready',
          synced_hash: 'mh_1',
          sync_end_hash: null,
        });
        assertCanonical.mockClear();
        await runUntilIdle();
        expect(await checkpoint()).toMatchObject({
          generation: '1',
          synced_hash: 'kh_101',
        });
        expect(assertCanonical).not.toHaveBeenCalledWith('kh_100', '100');
        expect(changed).not.toHaveBeenCalled();
      });

      it('applies a follow from the block that replaced a dropped one', async () => {
        await runUntilIdle();
        headers.mh_fork = { prevHash: 'mh_1', prevKeyHash: 'kh_100' };
        follows = ['mh_fork/1'];
        closeOn(['mh_1', 'mh_fork']);
        await runUntilIdle();
        expect(await checkpoint()).toMatchObject({
          generation: '1',
          synced_hash: 'kh_101',
        });
        expect(
          await db.query(
            'SELECT generation,from_address,to_address,kind FROM social_graph_projection_edges',
          ),
        ).toEqual([
          {
            generation: '1',
            from_address: edge.from,
            to_address: edge.to,
            kind: 'follow',
          },
        ]);
        expect(changed.mock.calls).toEqual([[scope, [edge.from, edge.to]]]);
      });

      it('falls back to the key block when the whole generation is dropped', async () => {
        await runUntilIdle();
        closeOn([]);
        await worker.tick();
        expect(await checkpoint()).toMatchObject({
          generation: '1',
          synced_hash: 'kh_100',
        });
        await runUntilIdle();
        expect(await checkpoint()).toMatchObject({
          generation: '1',
          synced_hash: 'kh_101',
        });
      });

      it('keeps the graph when the blocks with the follows survived', async () => {
        follows = ['mh_1/1', 'mh_2/1'];
        await runUntilIdle();
        changed.mockClear();
        closeOn(['mh_1', 'mh_2']);
        await expect(worker.tick()).resolves.toBe('progress');
        expect(await checkpoint()).toEqual({
          generation: '1',
          state: 'ready',
          synced_hash: 'mh_2',
          sync_end_hash: null,
        });
        await runUntilIdle();
        expect(await checkpoint()).toMatchObject({
          generation: '1',
          synced_hash: 'kh_101',
        });
        expect(
          await db.query(
            'SELECT generation,tx_hash FROM social_graph_projection_events ORDER BY tx_hash',
          ),
        ).toEqual([
          { generation: '1', tx_hash: 'mh_1/1' },
          { generation: '1', tx_hash: 'mh_2/1' },
        ]);
        expect(changed).not.toHaveBeenCalled();
      });

      it('rebuilds when one follow survived and another was dropped', async () => {
        follows = ['mh_2/1', 'mh_3/1'];
        await runUntilIdle();
        changed.mockClear();
        closeOn(['mh_1', 'mh_2']);
        await worker.tick();
        expect(await checkpoint()).toMatchObject({ state: 'rebuilding' });
        expect(changed).toHaveBeenCalledWith(scope);
      });

      it.each([
        ['back in the mempool', { blockHash: 'none', blockHeight: -1 }],
        ['mined again after the surviving parent', { blockHash: 'mh_fork' }],
        [
          'unknown to the node',
          Object.assign(new Error('Transaction not found'), {
            statusCode: 404,
          }),
        ],
      ])(
        'rebuilds when the block with the follow was dropped and the follow is %s',
        async (_, answer) => {
          follows = ['mh_3/1'];
          await runUntilIdle();
          changed.mockClear();
          node.getTransactionByHash = async () => {
            if (answer instanceof Error) throw answer;
            return answer;
          };
          closeOn(['mh_1', 'mh_2', 'mh_fork']);
          await worker.tick();
          expect(await checkpoint()).toMatchObject({ state: 'rebuilding' });
          expect(changed).toHaveBeenCalledWith(scope);
        },
      );

      it('rebuilds without asking the node when many follows are at stake', async () => {
        txCounts = { mh_2: 11 };
        follows = Array.from({ length: 11 }, (_, i) => `mh_2/${i + 1}`);
        await runUntilIdle();
        const lookups = jest.spyOn(node, 'getTransactionByHash');
        closeOn(['mh_1', 'mh_2']);
        await worker.tick();
        expect(await checkpoint()).toMatchObject({ state: 'rebuilding' });
        expect(lookups).not.toHaveBeenCalled();
      });

      it('keeps the checkpoint when the node fails during the follow check', async () => {
        follows = ['mh_2/1'];
        await runUntilIdle();
        closeOn(['mh_1', 'mh_2']);
        const lookup = node.getTransactionByHash;
        node.getTransactionByHash = async () => {
          throw new Error('RPC unavailable');
        };
        await expect(worker.tick()).rejects.toThrow('RPC unavailable');
        expect(await checkpoint()).toMatchObject({
          state: 'ready',
          synced_hash: 'mh_3',
        });
        node.getTransactionByHash = lookup;
        await runUntilIdle();
        expect(await checkpoint()).toMatchObject({
          generation: '1',
          synced_hash: 'kh_101',
        });
      });

      it('deletes the replaced generation once its rebuild is live', async () => {
        follows = ['mh_3/1'];
        await runUntilIdle();
        // mh_fork replaced mh_3 and holds the follow again, so the snapshot has it.
        closeOn(['mh_1', 'mh_2', 'mh_fork']);
        reader.policy = async () => ({
          height: '101',
          block_hash: 'kh_101',
          importing: false,
        });
        reader.page = async () => ({
          network: scope.network,
          contract: scope.contract,
          block_hash: 'kh_101',
          items: [{ Follow: [edge.from, edge.to] }],
          next_cursor: null,
          end_cursor: '1',
        });
        await runUntilIdle();
        const queries = new SocialGraphQueryService(db);
        expect(
          await queries.counts(
            await queries.ready(scope.network, scope.contract),
            edge.to,
          ),
        ).toMatchObject({ generation: '2', followers: '1' });
        expect(
          await db.query(
            'SELECT generation,state FROM social_graph_projection_scopes WHERE contract=$1',
            [scope.contract],
          ),
        ).toEqual([{ generation: '2', state: 'ready' }]);
        expect(
          await db.query(
            'SELECT DISTINCT generation FROM social_graph_projection_edges WHERE contract=$1',
            [scope.contract],
          ),
        ).toEqual([{ generation: '2' }]);
        // Kept: a follow re-included after the rebuild would otherwise notify twice.
        expect(
          await db.query(
            'SELECT generation,delivered FROM social_graph_projection_outbox',
          ),
        ).toEqual([{ generation: '1', delivered: true }]);
      });

      it('stays idle when pruning fails', async () => {
        await runUntilIdle();
        const prune = jest
          .spyOn(service, 'prune')
          .mockRejectedValueOnce(new Error('simulated prune failure'));
        const logged = jest
          .spyOn((worker as any).logger, 'error')
          .mockImplementation();
        try {
          await expect(worker.tick()).resolves.toBe('idle');
          expect(logged).toHaveBeenCalledWith(
            'Social graph prune failed',
            expect.any(Error),
          );
        } finally {
          prune.mockRestore();
        }
      });

      it('rebuilds when the key block was replaced', async () => {
        await runUntilIdle();
        generation = { key: 'kh_fork', micros: ['mh_fork'] };
        top = { hash: 'mh_fork', height: 100 };
        await worker.tick();
        expect(await checkpoint()).toMatchObject({ state: 'rebuilding' });
      });

      it('rebuilds when a key block checkpoint was replaced', async () => {
        generation = { key: 'kh_fork', micros: [] };
        top = { hash: 'kh_fork', height: 100 };
        await worker.tick();
        expect(await checkpoint()).toMatchObject({ state: 'rebuilding' });
      });

      it('rebuilds when the node forgot the dropped block', async () => {
        await runUntilIdle();
        closeOn(['mh_1', 'mh_2']);
        delete headers.mh_3;
        await worker.tick();
        expect(await checkpoint()).toMatchObject({ state: 'rebuilding' });
      });

      it('keeps the checkpoint when the node fails during the walk back', async () => {
        await runUntilIdle();
        closeOn(['mh_1', 'mh_2']);
        const dropped = headers.mh_3;
        Object.defineProperty(headers, 'mh_3', {
          configurable: true,
          get: () => {
            throw new Error('RPC unavailable');
          },
        });
        await expect(worker.tick()).rejects.toThrow('RPC unavailable');
        expect(await checkpoint()).toMatchObject({
          state: 'ready',
          synced_hash: 'mh_3',
        });
        Object.defineProperty(headers, 'mh_3', { value: dropped });
        await runUntilIdle();
        expect(await checkpoint()).toMatchObject({
          generation: '1',
          synced_hash: 'kh_101',
        });
      });

      it.each([
        ['restarts the window', [], { state: 'ready', synced_hash: 'kh_100' }],
        ['rebuilds', ['mh_3/5'], { state: 'rebuilding' }],
        // mh_2 survives, but restarting the window would read its follow again,
        // which catch-up refuses as a replay.
        ['rebuilds', ['mh_2/1'], { state: 'rebuilding' }],
      ])(
        '%s when its end is dropped halfway, given applied events %j',
        async (_, applied, expected) => {
          follows = applied;
          txCounts = { mh_3: 150 };
          await worker.tick(); // opens the window up to mh_3
          await worker.tick(); // applies its first page only
          expect(await checkpoint()).toMatchObject({ sync_end_hash: 'mh_3' });
          closeOn(['mh_1', 'mh_2']);
          await expect(worker.tick()).resolves.toBe(
            applied.length ? 'progress' : 'retry',
          );
          expect(await checkpoint()).toMatchObject(expected);
          if (applied.length) return;
          await runUntilIdle();
          expect(await checkpoint()).toMatchObject({
            generation: '1',
            synced_hash: 'kh_101',
            sync_end_hash: null,
          });
        },
      );
    });
    it('queues only actual live follows and retries scoped delivery without replay duplication', async () => {
      await db.query(
        'UPDATE social_graph_projection_scopes SET snapshot_height=100,notify_from_height=101',
      );
      const sync = new SocialGraphCatchupService(db, service);
      await sync.begin(scope, { hash: 'kh_history', height: '101' }, 'history');
      await sync.applyPage(scope, {
        expectedCursor: 'history',
        nextCursor: null,
        transactions: [
          {
            hash: 'th_history',
            height: '100',
            position: '1',
            events: [{ index: 0, changes: [edge] }],
          },
        ],
      });
      expect(
        await db.query('SELECT * FROM social_graph_projection_outbox'),
      ).toHaveLength(0);
      await sync.begin(scope, { hash: 'kh_live', height: '102' }, 'live');
      const live = { ...edge, from: 'ak_c' };
      await sync.applyPage(scope, {
        expectedCursor: 'live',
        nextCursor: null,
        transactions: [
          {
            hash: 'th_live',
            height: '101',
            position: '2',
            events: [
              { index: 0, changes: [live] },
              { index: 1, changes: [live] },
            ],
          },
        ],
      });
      expect(
        await db.query('SELECT * FROM social_graph_projection_outbox'),
      ).toHaveLength(1);
      const emitter: any = {
        emitAsync: jest
          .fn()
          .mockRejectedValueOnce(new Error('temporary delivery failure'))
          .mockResolvedValue([true]),
      };
      const outbox = new SocialGraphOutboxService(db, emitter);
      await outbox.dispatch(scope);
      expect(
        (
          await db.query('SELECT delivered FROM social_graph_projection_outbox')
        )[0].delivered,
      ).toBe(false);
      await outbox.dispatch(scope);
      expect(emitter.emitAsync).toHaveBeenCalledTimes(1);
      await db.query(
        "UPDATE social_graph_projection_outbox SET next_attempt_at=now()-interval '1 second'",
      );
      await outbox.dispatch(scope);
      expect(emitter.emitAsync).toHaveBeenCalledTimes(2);
      expect(emitter.emitAsync.mock.calls[1][1].graphScope).toEqual({
        network: scope.network,
        contract: scope.contract,
        eventIndex: 0,
      });
      expect(
        (
          await db.query('SELECT delivered FROM social_graph_projection_outbox')
        )[0].delivered,
      ).toBe(true);
    });
    it('does not dispatch outbox rows from an invalidated generation', async () => {
      await db.query(
        "INSERT INTO social_graph_projection_outbox(network,contract,generation,tx_hash,event_index,height,follower,followed) VALUES('ae_dev','ct_source',1,'th_old',0,100,'ak_a','ak_b')",
      );
      await service.invalidateAfterReorg(scope);
      const emitter: any = { emitAsync: jest.fn() };
      await new SocialGraphOutboxService(db, emitter).dispatch(scope);
      expect(emitter.emitAsync).not.toHaveBeenCalled();
      expect(
        (
          await db.query('SELECT delivered FROM social_graph_projection_outbox')
        )[0].delivered,
      ).toBe(false);
    });

    it('prunes older generations of one contract, oldest first and a batch at a time, and keeps the outbox', async () => {
      await db.query(
        "INSERT INTO social_graph_projection_scopes(network,contract,generation,state) VALUES('ae_dev','ct_source',2,'ready'),('ae_dev','ct_source',3,'ready')",
      );
      for (const [contract, generation] of [
        ['ct_source', '1'],
        ['ct_source', '2'],
        ['ct_source', '3'],
        ['ct_destination', '1'],
      ]) {
        const tx = `th_${contract}_${generation}`;
        await service.applyEvent(
          { network: scope.network, contract, generation },
          event(tx),
          [edge],
        );
        await db.query(
          "INSERT INTO social_graph_projection_rates(network,contract,generation,address,last_follow_height) VALUES($1,$2,$3,'ak_a',100)",
          [scope.network, contract, generation],
        );
        await db.query(
          "INSERT INTO social_graph_projection_outbox(network,contract,generation,tx_hash,event_index,height,follower,followed) VALUES($1,$2,$3,$4,0,100,'ak_a','ak_b')",
          [scope.network, contract, generation, tx],
        );
      }
      const expectLeft = async (tables: string[], generations: string[]) => {
        for (const table of tables) {
          const rows = await db.query(
            `SELECT DISTINCT contract||':'||generation AS generation FROM social_graph_projection_${table} ORDER BY 1`,
          );
          expect({ table, generations: rows.map((r) => r.generation) }).toEqual(
            { table, generations },
          );
        }
      };
      const tables = ['scopes', 'edges', 'counts', 'dirty', 'events', 'rates'];
      const current = { ...scope, generation: '3' };
      await service.prune(current, 1);
      await expectLeft(tables, [
        'ct_destination:1',
        'ct_source:2',
        'ct_source:3',
      ]);
      await service.prune(current, 100);
      await service.prune(current, 100);
      await expectLeft(tables, ['ct_destination:1', 'ct_source:3']);
      await expectLeft(
        ['outbox'],
        ['ct_destination:1', 'ct_source:1', 'ct_source:2', 'ct_source:3'],
      );
    });

    it('keeps live reads consistent while indexing complete transactions within a generation', async () => {
      await db.query(
        "UPDATE social_graph_projection_scopes SET synced_hash='kh_ready',synced_height=100,snapshot_height=90",
      );
      const sync = new SocialGraphCatchupService(db, service),
        queries = new SocialGraphQueryService(db);
      await sync.begin(scope, { hash: 'kh_end', height: '101' }, 'live1');
      await sync.applyPage(scope, {
        expectedCursor: 'live1',
        nextCursor: 'live2',
        transactions: [
          {
            hash: 'th_liveprefix',
            height: '100',
            position: '1',
            events: [{ index: 0, changes: [edge] }],
          },
        ],
      });
      const ready = await queries.ready(scope.network, scope.contract);
      expect(await queries.counts(ready, 'ak_b')).toMatchObject({
        followers: '1',
        completed_height: '100',
        pending_height: '100',
        catching_up: true,
      });
      expect(
        (await queries.connections(ready, 'ak_b', 'followers', 20)).addresses,
      ).toEqual(['ak_a']);
      await sync.applyPage(scope, {
        expectedCursor: 'live2',
        nextCursor: null,
        transactions: [],
      });
      expect(await queries.counts(ready, 'ak_b')).toMatchObject({
        completed_height: '101',
        pending_height: null,
        catching_up: false,
      });
    });

    it('persists verified migration boundaries and never guesses from the projection snapshot', async () => {
      const target = { ...scope, generation: '2' },
        importer = new SocialGraphSnapshotService(db, service);
      const reader: any = {
        identity: scope,
        assertCanonical: async () => {},
        policy: async () => ({
          height: '120',
          block_hash: 'kh_snap',
          importing: false,
          import_source: 'ct_previous',
        }),
        migrationEvidence: jest
          .fn()
          .mockRejectedValueOnce(new Error('activation missing')),
      };
      await expect(importer.begin(target, reader)).rejects.toThrow(
        'activation missing',
      );
      expect(
        await db.query(
          'SELECT * FROM social_graph_projection_scopes WHERE generation=2',
        ),
      ).toHaveLength(0);
      reader.migrationEvidence.mockResolvedValue({
        sourceCutoff: '100',
        activationHeight: '110',
        proof: {
          kind: 'frozen-source',
          freeze_tx: 'th_freeze',
          activation_tx: 'th_activate',
        },
      });
      await importer.begin(target, reader);
      expect(
        await new SocialGraphQueryService(db).status(
          scope.network,
          scope.contract,
        ),
      ).toMatchObject({
        generation: '2',
        state: 'importing',
        snapshot_height: '120',
        source_cutoff: '100',
        activation_height: '110',
        migration_evidence: { kind: 'frozen-source' },
      });
    });
    it('rolls back and reapplies its isolated schema migration cleanly', async () => {
      const runner = db.createQueryRunner();
      try {
        const migration = new SocialGraphProjection1718900000035();
        await migration.down(runner);
        expect(
          (
            await runner.query(
              "SELECT to_regclass('social_graph_projection_scopes') AS name",
            )
          )[0].name,
        ).toBeNull();
        expect(
          (
            await runner.query(
              "SELECT to_regclass('social_graph_projection_outbox') AS name",
            )
          )[0].name,
        ).toBeNull();
        await migration.up(runner);
        expect(
          (
            await runner.query(
              "SELECT to_regclass('social_graph_projection_scopes') AS name",
            )
          )[0].name,
        ).toBe('social_graph_projection_scopes');
      } finally {
        await runner.release();
      }
    });
  },
);
