import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { IndexerService } from './indexer.service';

/**
 * The backward backfill walks the chain from the middleware tip down to
 * genesis and is the only thing that makes historical data complete. These
 * specs drive it from the outside: the middleware is a stubbed HTTP endpoint,
 * the checkpoint is the one `sync_state` row, and block syncing is recorded,
 * so they check the heights covered and the checkpoint left behind rather
 * than how the loop is written.
 */

const MDW_URL = 'https://mdw.test/mdw';

type SyncStateRow = {
  id: string;
  last_synced_height: number;
  last_synced_hash: string;
  tip_height: number;
  is_bulk_mode: boolean;
  backward_synced_height: number | null;
  live_synced_height: number | null;
};

class SyncStateTable {
  row: SyncStateRow | null = null;

  async findOne(): Promise<SyncStateRow | null> {
    return this.row ? { ...this.row } : null;
  }

  async save(row: SyncStateRow): Promise<SyncStateRow> {
    this.row = { ...row };
    return row;
  }

  async update(_where: unknown, patch: Partial<SyncStateRow>): Promise<void> {
    if (this.row) Object.assign(this.row, patch);
  }
}

class Middleware {
  tip = 0;
  available = true;
  statusRequests = 0;

  readonly fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href !== `${MDW_URL}/v3/status`) {
      return new Response('unexpected request', { status: 418 });
    }
    this.statusRequests++;
    // A 4xx is not retried by fetchJson; a 5xx would add two 3 s back-offs.
    if (!this.available) return new Response('unavailable', { status: 404 });
    return Response.json({ mdw_height: this.tip });
  };
}

type SyncedRange = { start: number; end: number; bulk: boolean };

class BlockSyncRecorder {
  readonly ranges: SyncedRange[] = [];
  inFlight = 0;
  maxInFlight = 0;
  private readonly failures = new Map<number, Error>();
  private readonly holds = new Map<number, Promise<void>>();
  private readonly arrivals = new Map<number, () => void>();

  constructor(private readonly state: SyncStateTable) {}

  /** Make the n-th call (1-based) fail. */
  failCall(n: number, error = new Error('middleware page failed')): void {
    this.failures.set(n, error);
  }

  /** Keep the n-th call in flight until the returned function is called. */
  holdCall(n: number): { reached: Promise<void>; release: () => void } {
    let release!: () => void;
    this.holds.set(n, new Promise<void>((resolve) => (release = resolve)));
    const reached = new Promise<void>((resolve) =>
      this.arrivals.set(n, resolve),
    );
    return { reached, release };
  }

  readonly syncBlockRange = async (
    start: number,
    end: number,
    backward: boolean,
  ): Promise<void> => {
    expect(backward).toBe(true);
    const call = this.ranges.length + 1;
    this.ranges.push({ start, end, bulk: !!this.state.row?.is_bulk_mode });
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      this.arrivals.get(call)?.();
      await this.holds.get(call);
      const failure = this.failures.get(call);
      if (failure) throw failure;
    } finally {
      this.inFlight--;
    }
  };

  /** Heights whose range finished without error, with repeats. */
  syncedHeights(): number[] {
    const failed = new Set(this.failures.keys());
    return this.ranges.flatMap((range, index) =>
      failed.has(index + 1)
        ? []
        : Array.from(
            { length: range.end - range.start + 1 },
            (_, i) => range.start + i,
          ),
    );
  }
}

type MdwSettings = {
  bulkModeThreshold: number;
  bulkModeBatchBlocks: number;
  backfillBatchBlocks: number;
  parallelWorkers: number;
  syncIntervalMs: number;
  disableMdwSync: boolean;
};

function setup(settings: Partial<MdwSettings> = {}) {
  const state = new SyncStateTable();
  const middleware = new Middleware();
  const blocks = new BlockSyncRecorder(state);
  const events: string[] = [];
  const emitter = new EventEmitter2();
  emitter.onAny((event) => events.push(String(event)));
  const plugins = {
    initializePluginSyncStates: jest.fn(async () => undefined),
    catchUpToHeight: jest.fn(async () => undefined),
  };
  const config = new ConfigService({
    mdw: {
      middlewareUrl: MDW_URL,
      bulkModeThreshold: 100,
      bulkModeBatchBlocks: 1000,
      backfillBatchBlocks: 50,
      parallelWorkers: 2,
      syncIntervalMs: 3000,
      disableMdwSync: true,
      ...settings,
    },
  });
  const unused = undefined as any;
  const indexer = new IndexerService(
    unused,
    unused,
    state as any,
    unused,
    unused,
    config,
    unused,
    emitter,
    unused,
    plugins as any,
    blocks as any,
  );
  return { indexer, state, middleware, blocks, events, plugins };
}

function checkpoint(backward: number, tip = backward): SyncStateRow {
  return {
    id: 'global',
    last_synced_height: backward,
    last_synced_hash: '',
    tip_height: tip,
    is_bulk_mode: false,
    backward_synced_height: backward,
    live_synced_height: tip,
  };
}

// Genesis (height 0) is synced only when a batch happens to reach below 1, so
// it may be missing, but like every other height it must never repeat.
function expectEveryHeightOnce(heights: number[], tip: number): void {
  const counts = new Map<number, number>();
  for (const h of heights) counts.set(h, (counts.get(h) ?? 0) + 1);
  const repeated = [...counts].filter(([, n]) => n > 1).map(([h]) => h);
  const missing: number[] = [];
  for (let h = 1; h <= tip; h++) if (!counts.has(h)) missing.push(h);
  const outside = heights.filter((h) => h < 0 || h > tip);
  expect({ repeated, missing, outside }).toEqual({
    repeated: [],
    missing: [],
    outside: [],
  });
}

// Deterministic so a failing case can be reproduced from its title.
function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('IndexerService', () => {
  const originalFetch = globalThis.fetch;
  let middleware: Middleware;

  function useMiddleware(m: Middleware): void {
    middleware = m;
    globalThis.fetch = m.fetch as typeof fetch;
  }

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.useRealTimers();
  });

  describe('on boot', () => {
    it('starts a new checkpoint at the middleware tip, so backfill walks down from there', async () => {
      const t = setup();
      useMiddleware(t.middleware);
      t.middleware.tip = 5000;

      await t.indexer.onModuleInit();

      expect(t.state.row).toMatchObject({
        id: 'global',
        tip_height: 5000,
        backward_synced_height: 5000,
        live_synced_height: 0,
        is_bulk_mode: false,
      });
      expect(t.plugins.initializePluginSyncStates).toHaveBeenCalled();
    });

    it('resumes an existing checkpoint instead of starting over', async () => {
      const t = setup();
      useMiddleware(t.middleware);
      t.middleware.tip = 9000;
      t.state.row = checkpoint(1200, 8000);

      await t.indexer.onModuleInit();

      expect(t.state.row).toEqual(checkpoint(1200, 8000));
      expect(t.middleware.statusRequests).toBe(0);
    });

    it.each([
      { tip: 900, last: 700, backward: 900 },
      { tip: 0, last: 700, backward: 700 },
    ])(
      'upgrades a checkpoint saved before backward/live heights existed (tip $tip, last $last)',
      async ({ tip, last, backward }) => {
        const t = setup();
        useMiddleware(t.middleware);
        t.state.row = {
          ...checkpoint(0),
          tip_height: tip,
          last_synced_height: last,
          backward_synced_height: null,
          live_synced_height: null,
        };

        await t.indexer.onModuleInit();

        expect(t.state.row).toMatchObject({
          backward_synced_height: backward,
          live_synced_height: last,
        });
      },
    );

    it('polls the middleware on the configured interval and stops on shutdown', async () => {
      jest.useFakeTimers();
      const t = setup({ disableMdwSync: false, syncIntervalMs: 1000 });
      useMiddleware(t.middleware);
      t.middleware.tip = 10;
      t.state.row = checkpoint(0, 10);

      await t.indexer.onModuleInit();
      expect(t.middleware.statusRequests).toBe(0);

      await jest.advanceTimersByTimeAsync(3000);
      expect(t.middleware.statusRequests).toBe(3);

      t.indexer.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(3000);
      expect(t.middleware.statusRequests).toBe(3);
    });

    it('does not poll when mdw sync is disabled', async () => {
      jest.useFakeTimers();
      const t = setup({ disableMdwSync: true, syncIntervalMs: 1000 });
      useMiddleware(t.middleware);
      t.state.row = checkpoint(0, 10);

      await t.indexer.onModuleInit();
      await jest.advanceTimersByTimeAsync(5000);

      expect(t.middleware.statusRequests).toBe(0);
      t.indexer.onModuleDestroy();
    });
  });

  describe('backward backfill', () => {
    type Shape = {
      tip: number;
      threshold: number;
      bulkBatch: number;
      batch: number;
    };

    const fixed: Shape[] = [
      { tip: 1, threshold: 100, bulkBatch: 1000, batch: 50 },
      { tip: 10, threshold: 100, bulkBatch: 1000, batch: 50 },
      { tip: 100, threshold: 100, bulkBatch: 1000, batch: 50 },
      { tip: 101, threshold: 100, bulkBatch: 1000, batch: 50 },
      { tip: 150, threshold: 100, bulkBatch: 1000, batch: 50 },
      { tip: 5000, threshold: 100, bulkBatch: 1000, batch: 50 },
      { tip: 4321, threshold: 250, bulkBatch: 333, batch: 7 },
      { tip: 500, threshold: 0, bulkBatch: 1, batch: 1 },
    ];
    const random = mulberry32(0x5eed);
    const generated: Shape[] = Array.from({ length: 25 }, () => ({
      tip: 1 + Math.floor(random() * 3000),
      threshold: Math.floor(random() * 400),
      bulkBatch: 1 + Math.floor(random() * 700),
      batch: 1 + Math.floor(random() * 120),
    }));

    it.each([...fixed, ...generated])(
      'syncs every height from tip $tip down to height 1 exactly once (threshold $threshold, bulk batch $bulkBatch, batch $batch)',
      async ({ tip, threshold, bulkBatch, batch }) => {
        const t = setup({
          bulkModeThreshold: threshold,
          bulkModeBatchBlocks: bulkBatch,
          backfillBatchBlocks: batch,
        });
        useMiddleware(t.middleware);
        t.middleware.tip = tip;
        t.state.row = checkpoint(tip);

        await t.indexer.sync();

        expectEveryHeightOnce(t.blocks.syncedHeights(), tip);
        // Newest first, each range directly below the previous one.
        t.blocks.ranges.slice(1).forEach((range, i) => {
          expect(range.end).toBe(t.blocks.ranges[i].start - 1);
        });
        expect([0, -1]).toContain(t.state.row!.backward_synced_height);
        expect(t.indexer.getIsRunning()).toBe(false);
      },
    );

    it('uses bulk batches while far behind, normal batches near genesis, and announces the switch', async () => {
      const t = setup({
        bulkModeThreshold: 100,
        bulkModeBatchBlocks: 300,
        backfillBatchBlocks: 50,
      });
      useMiddleware(t.middleware);
      t.middleware.tip = 1000;
      t.state.row = checkpoint(1000);

      await t.indexer.sync();

      expect(t.blocks.ranges).toEqual([
        { start: 701, end: 1000, bulk: true },
        { start: 401, end: 700, bulk: true },
        { start: 101, end: 400, bulk: true },
        { start: 51, end: 100, bulk: false },
        { start: 1, end: 50, bulk: false },
      ]);
      expect(t.events).toEqual([
        'sync.bulk-mode-changed',
        'sync.bulk-complete',
        'sync.bulk-mode-changed',
      ]);
    });

    it('lets plugins catch up to the current tip on every tick, even once backfill is done', async () => {
      const t = setup();
      useMiddleware(t.middleware);
      t.middleware.tip = 777;
      t.state.row = checkpoint(0, 700);

      await t.indexer.sync();

      expect(t.plugins.catchUpToHeight).toHaveBeenCalledWith(777);
      expect(t.state.row.tip_height).toBe(777);
      expect(t.blocks.ranges).toEqual([]);
    });

    it.each([
      {
        mode: 'normal',
        settings: { backfillBatchBlocks: 50, bulkModeThreshold: 1000 },
      },
      {
        mode: 'bulk',
        settings: { bulkModeBatchBlocks: 50, bulkModeThreshold: 10 },
      },
    ])(
      'keeps the checkpoint above a failed range and retries exactly that range on the next tick ($mode mode)',
      async ({ settings }) => {
        const t = setup(settings);
        useMiddleware(t.middleware);
        t.middleware.tip = 200;
        t.state.row = checkpoint(200);
        t.blocks.failCall(2);

        await t.indexer.sync();

        expect(t.blocks.ranges.map(({ start, end }) => [start, end])).toEqual([
          [151, 200],
          [101, 150],
        ]);
        expect(t.state.row.backward_synced_height).toBe(150);
        expect(t.indexer.getIsRunning()).toBe(false);

        await t.indexer.sync();

        expect(t.blocks.ranges[2]).toMatchObject({ start: 101, end: 150 });
        expectEveryHeightOnce(t.blocks.syncedHeights(), 200);
        expect(t.state.row.backward_synced_height).toBe(0);
      },
    );

    it('changes nothing while the middleware status is unavailable, then continues', async () => {
      const t = setup();
      useMiddleware(t.middleware);
      t.middleware.tip = 120;
      t.middleware.available = false;
      t.state.row = checkpoint(120);

      await expect(t.indexer.sync()).resolves.toBeUndefined();

      expect(t.state.row).toEqual(checkpoint(120));
      expect(t.blocks.ranges).toEqual([]);
      expect(t.indexer.getIsRunning()).toBe(false);

      middleware.available = true;
      await t.indexer.sync();

      expectEveryHeightOnce(t.blocks.syncedHeights(), 120);
    });

    it('runs one backfill at a time, while ticks during a batch keep the tip and plugins current', async () => {
      jest.useFakeTimers();
      const t = setup({
        disableMdwSync: false,
        syncIntervalMs: 1000,
        backfillBatchBlocks: 50,
        bulkModeThreshold: 1000,
      });
      useMiddleware(t.middleware);
      t.middleware.tip = 200;
      t.state.row = checkpoint(200);
      const second = t.blocks.holdCall(2);

      await t.indexer.onModuleInit();
      const backfill = t.indexer.sync(); // what the first tick does
      await second.reached;
      t.middleware.tip = 260;
      await jest.advanceTimersByTimeAsync(3000);

      expect(t.indexer.getIsRunning()).toBe(true);
      expect(t.plugins.catchUpToHeight).toHaveBeenLastCalledWith(260);
      expect(t.state.row.tip_height).toBe(260);
      expect(t.blocks.ranges).toHaveLength(2);

      second.release();
      await backfill;
      t.indexer.onModuleDestroy();

      expect(t.blocks.maxInFlight).toBe(1);
      expectEveryHeightOnce(t.blocks.syncedHeights(), 200);
      expect(t.state.row.backward_synced_height).toBe(0);
      expect(t.indexer.getIsRunning()).toBe(false);
    });

    it('refreshes the tip once at a time when plugin catch-up outlasts the interval', async () => {
      jest.useFakeTimers();
      const t = setup({ disableMdwSync: false, syncIntervalMs: 1000 });
      useMiddleware(t.middleware);
      t.middleware.tip = 10;
      t.state.row = checkpoint(0, 10);
      let finishCatchUp!: () => void;
      t.plugins.catchUpToHeight.mockImplementationOnce(
        () =>
          new Promise<undefined>(
            (resolve) => (finishCatchUp = () => resolve(undefined)),
          ),
      );

      await t.indexer.onModuleInit();
      await jest.advanceTimersByTimeAsync(3000); // two ticks during tick 1's catch-up

      expect(t.middleware.statusRequests).toBe(1);
      expect(t.plugins.catchUpToHeight).toHaveBeenCalledTimes(1);

      finishCatchUp();
      await jest.advanceTimersByTimeAsync(1000);
      t.indexer.onModuleDestroy();

      expect(t.middleware.statusRequests).toBe(2);
      expect(t.plugins.catchUpToHeight).toHaveBeenCalledTimes(2);
    });
  });
});
