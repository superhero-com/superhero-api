import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import moment from 'moment';
import request from 'supertest';
import { CommunityFactoryService } from './ae/community-factory.service';
import { WebSocketService } from './ae/websocket.service';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { SyncState } from './mdw-sync/entities/sync-state.entity';
import { IndexerService } from './mdw-sync/services/indexer.service';

const NOW = Date.UTC(2026, 0, 31, 12);

describe('AppController', () => {
  let app: INestApplication;
  let factory: Record<string, unknown>;
  let syncState: Partial<SyncState> | null;
  let connected: boolean;
  let indexing: boolean;
  let startedAt: moment.Moment;

  const get = async (path: string) =>
    (await request(app.getHttpServer()).get(path).expect(200)).body;

  beforeEach(async () => {
    factory = {
      address: 'ct_factory',
      deployed_at_block_height: 123,
      collections: { 'WORDS-ak_1': { name: 'WORDS' } },
    };
    syncState = { id: 'global', tip_height: 250, backward_synced_height: 200 };
    connected = true;
    indexing = true;
    startedAt = moment(NOW).subtract({ days: 1, hours: 2, minutes: 3, s: 4 });
    jest.spyOn(Date, 'now').mockReturnValue(NOW);

    const module = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        {
          provide: AppService,
          useFactory: () => ({ startedAt, getApiVersion: () => '1.2.3' }),
        },
        {
          provide: CommunityFactoryService,
          useValue: { getCurrentFactory: async () => factory },
        },
        {
          provide: WebSocketService,
          useValue: { isConnected: () => connected },
        },
        {
          provide: getRepositoryToken(SyncState),
          useValue: {
            findOne: async ({ where }) =>
              syncState?.id === where.id ? syncState : null,
          },
        },
        {
          provide: IndexerService,
          useValue: { getIsRunning: () => indexing },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  describe('GET /stats', () => {
    it('reports sync progress, connection and uptime', async () => {
      expect(await get('/stats')).toEqual({
        apiVersion: '1.2.3',
        mdwConnected: true,
        fullSyncing: true,
        syncingLatestBlocks: true,
        currentBlockNumber: 250,
        // Backfill runs from the tip down to genesis.
        lastSyncedBlockNumber: 200,
        remainingBlocksToSync: 200,
        bclBlockNumber: 123,
        uptime: '1d 2h 3m 4s',
        uptimeDurationSeconds: 93_784,
      });
    });

    it('shows a finished backfill and an idle, disconnected indexer', async () => {
      syncState.backward_synced_height = 0;
      connected = false;
      indexing = false;

      expect(await get('/stats')).toMatchObject({
        mdwConnected: false,
        fullSyncing: false,
        syncingLatestBlocks: false,
        lastSyncedBlockNumber: 0,
        remainingBlocksToSync: 0,
      });
    });

    it('counts from the tip when the backfill has not started', async () => {
      syncState.backward_synced_height = null;

      expect(await get('/stats')).toMatchObject({
        lastSyncedBlockNumber: 250,
        remainingBlocksToSync: 250,
      });
    });

    it('answers with zeros on a database that was never synced', async () => {
      syncState = null;
      delete factory.deployed_at_block_height;

      expect(await get('/stats')).toMatchObject({
        currentBlockNumber: 0,
        lastSyncedBlockNumber: 0,
        remainingBlocksToSync: 0,
        bclBlockNumber: 0,
      });
    });

    it('counts every day of an uptime over a month', async () => {
      startedAt.subtract(44, 'days');

      expect((await get('/stats')).uptime).toBe('45d 2h 3m 4s');
    });
  });

  it('GET /factory returns the current factory', async () => {
    expect(await get('/factory')).toEqual(factory);
  });

  it('GET /contracts lists the factory contract', async () => {
    expect(await get('/contracts')).toEqual([
      { contractId: 'ct_factory', description: 'Community Factory' },
    ]);
  });
});
