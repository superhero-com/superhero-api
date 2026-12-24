/**
 * GET /api/mdw/health over a real HTTP server. It is what an operator or an
 * uptime check reads to decide whether the indexer needs attention, so the
 * overall status must escalate to `critical` whenever any critical condition
 * holds, whatever else is also wrong.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { PluginSyncState } from './entities/plugin-sync-state.entity';
import { SyncState } from './entities/sync-state.entity';
import { Tx } from './entities/tx.entity';
import { MdwController } from './mdw.controller';
import { BlockValidationService } from './services/block-validation.service';
import { IndexerService } from './services/indexer.service';
import { LiveIndexerService } from './services/live-indexer.service';
import { PluginRegistryService } from './services/plugin-registry.service';

type World = {
  syncState: Partial<SyncState> | null;
  pluginStates: Partial<PluginSyncState>[];
  totalTxs: number;
  backfillRunning: boolean;
  liveActive: boolean;
  validating: boolean;
};

const TIP = 1_000_000;

function indexer(overrides: Partial<SyncState> = {}): Partial<SyncState> {
  return {
    id: 'global',
    tip_height: TIP,
    backward_synced_height: 0,
    live_synced_height: TIP,
    last_synced_height: 0,
    is_bulk_mode: false,
    ...overrides,
  };
}

describe('GET /api/mdw/health (real HTTP)', () => {
  let app: INestApplication;
  let world: World;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [MdwController],
      providers: [
        {
          provide: getRepositoryToken(SyncState),
          useValue: { findOne: async () => world.syncState },
        },
        {
          provide: getRepositoryToken(PluginSyncState),
          useValue: { find: async () => world.pluginStates },
        },
        {
          provide: getRepositoryToken(Tx),
          useValue: { count: async () => world.totalTxs },
        },
        {
          provide: PluginRegistryService,
          useValue: { getPlugins: () => [{ name: 'social' }, { name: 'bcl' }] },
        },
        {
          provide: IndexerService,
          useValue: { getIsRunning: () => world.backfillRunning },
        },
        {
          provide: LiveIndexerService,
          useValue: { getIsActive: () => world.liveActive },
        },
        {
          provide: BlockValidationService,
          useValue: { getIsValidating: () => world.validating },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    world = {
      syncState: indexer(),
      pluginStates: [],
      totalTxs: 42,
      backfillRunning: false,
      liveActive: true,
      validating: false,
    };
  });

  const health = async () =>
    (await request(app.getHttpServer()).get('/api/mdw/health').expect(200))
      .body;

  describe('overall status', () => {
    it.each([
      {
        when: 'backfill is done and live sync is at the tip',
        state: {},
        status: 'healthy',
      },
      {
        when: 'live sync is at the tip while backfill is under way',
        state: { backward_synced_height: 5_000 },
        status: 'healthy',
      },
      {
        when: 'live sync lags 100 blocks after backfill',
        state: { live_synced_height: TIP - 100 },
        status: 'healthy',
      },
      {
        when: 'live sync lags 101 blocks after backfill',
        state: { live_synced_height: TIP - 101 },
        status: 'warning',
      },
      {
        when: 'live sync lags 1000 blocks during backfill',
        state: {
          backward_synced_height: 5_000,
          live_synced_height: TIP - 1000,
        },
        status: 'healthy',
      },
      {
        when: 'live sync lags 1001 blocks during backfill',
        state: {
          backward_synced_height: 5_000,
          live_synced_height: TIP - 1001,
        },
        status: 'warning',
      },
      {
        when: 'backfill has 10 000 blocks to go',
        state: { backward_synced_height: 10_000 },
        status: 'healthy',
      },
      {
        when: 'backfill has more than 10 000 blocks to go',
        state: { backward_synced_height: 10_001 },
        status: 'warning',
      },
      {
        when: 'live sync lags 5000 blocks',
        state: { live_synced_height: TIP - 5000 },
        status: 'warning',
      },
      {
        when: 'live sync lags more than 5000 blocks',
        state: { live_synced_height: TIP - 5001 },
        status: 'critical',
      },
      {
        when: 'backfill has 50 000 blocks to go',
        state: { backward_synced_height: 50_000 },
        status: 'warning',
      },
      {
        when: 'backfill has more than 50 000 blocks to go',
        state: { backward_synced_height: 50_001 },
        status: 'critical',
      },
    ])('is $status when $when', async ({ state, status }) => {
      world.syncState = indexer(state);

      expect((await health()).status).toBe(status);
    });

    it.each([
      { when: 'live sync is at the tip', state: {} },
      {
        when: 'live sync also lags 500 blocks',
        state: { live_synced_height: TIP - 500 },
      },
      {
        when: 'backfill also has 20 000 blocks to go',
        state: { backward_synced_height: 20_000 },
      },
    ])(
      'is critical when the live indexer has no subscriptions and $when',
      async ({ state }) => {
        world.syncState = indexer(state);
        world.liveActive = false;

        const body = await health();

        expect(body.status).toBe('critical');
        expect(body.liveSync).toMatchObject({
          status: 'inactive',
          isActive: false,
        });
      },
    );

    it('is critical, with the reason, when the indexer has no checkpoint', async () => {
      world.syncState = null;
      world.pluginStates = [
        {
          plugin_name: 'social',
          last_synced_height: 10,
          backward_synced_height: 5,
          live_synced_height: 10,
          start_from_height: 1,
        },
      ];

      expect(await health()).toEqual({
        status: 'critical',
        totalTxs: 42,
        error: 'Sync state not found',
        plugins: [
          {
            name: 'social',
            lastSyncedHeight: 10,
            backwardSyncedHeight: 5,
            liveSyncedHeight: 10,
            startFromHeight: 1,
          },
        ],
        registeredPlugins: ['social', 'bcl'],
      });
    });
  });

  describe('progress report', () => {
    it('reports backfill as running, with its progress, while it walks down', async () => {
      world.syncState = indexer({
        tip_height: 1000,
        backward_synced_height: 250,
        live_synced_height: 990,
        is_bulk_mode: true,
      });
      world.backfillRunning = true;

      const body = await health();

      expect(body.backwardSync).toEqual({
        status: 'running',
        syncedHeight: 250,
        tipHeight: 1000,
        remainingBlocks: 250,
        progressPercent: 75,
        mode: 'bulk',
        isRunning: true,
      });
      expect(body.liveSync).toMatchObject({
        syncedHeight: 990,
        lag: 10,
        progressPercent: 99,
        gapFromBackwardSync: 740,
      });
    });

    it.each([
      { running: false, backward: 250, expected: 'stopped' },
      { running: false, backward: 0, expected: 'complete' },
      { running: true, backward: 0, expected: 'complete' },
      { running: false, backward: -1, expected: 'complete' },
    ])(
      'reports backfill as $expected at height $backward when running=$running',
      async ({ running, backward, expected }) => {
        world.syncState = indexer({ backward_synced_height: backward });
        world.backfillRunning = running;

        const body = await health();

        expect(body.backwardSync.status).toBe(expected);
        expect(body.backwardSync.remainingBlocks).toBe(Math.max(0, backward));
      },
    );

    it('never reports progress outside 0-100 % or divides by a zero tip', async () => {
      world.syncState = indexer({
        tip_height: 0,
        backward_synced_height: 10,
        live_synced_height: 20,
      });

      const body = await health();

      expect(body.backwardSync.progressPercent).toBe(0);
      expect(body.liveSync.progressPercent).toBe(0);
      expect(body.liveSync.lag).toBe(0);
    });

    it('lists every plugin checkpoint next to the registered plugins', async () => {
      world.pluginStates = [
        {
          plugin_name: 'bcl',
          last_synced_height: 900,
          backward_synced_height: 100,
          live_synced_height: 900,
          start_from_height: 50,
        },
      ];
      world.validating = true;

      const body = await health();

      expect(body.plugins).toEqual([
        {
          name: 'bcl',
          lastSyncedHeight: 900,
          backwardSyncedHeight: 100,
          liveSyncedHeight: 900,
          startFromHeight: 50,
        },
      ]);
      expect(body.registeredPlugins).toEqual(['social', 'bcl']);
      expect(body.validation.status).toBe('validating');
      expect(body.totalTxs).toBe(42);
    });
  });
});
