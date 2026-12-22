import 'dotenv/config';
import { once } from 'events';
import { AddressInfo } from 'net';
import { getQueueToken } from '@nestjs/bull';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { WebSocketServer } from 'ws';
import { AePricingService } from '@/ae-pricing/ae-pricing.service';
import { AeSdkService } from '@/ae/ae-sdk.service';
import { CoinGeckoService } from '@/ae/coin-gecko.service';
import { CommunityFactoryService } from '@/ae/community-factory.service';
import { WebSocketService } from '@/ae/websocket.service';
import { AppController } from '@/app.controller';
import { AppService } from '@/app.service';
import { ACTIVE_NETWORK, BCL_FACTORY } from '@/configs';
import { SyncState } from '@/mdw-sync/entities/sync-state.entity';
import { IndexerService } from '@/mdw-sync/services/indexer.service';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { DELETE_OLD_TOKENS_QUEUE } from '@/tokens/queues/constants';

const d = process.env.DB_HOST ? describe : describe.skip;

// Real services on a throwaway database and a local middleware socket. Not
// AppModule: booting it starts the indexer against the configured database.
d('AppController (integration)', () => {
  let db: IsolatedDb;
  let middleware: WebSocketServer;
  let app: INestApplication;

  const stats = async () =>
    (await request(app.getHttpServer()).get('/stats').expect(200)).body;

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [SyncState],
      migrations: [],
    });
    await db.dataSource.synchronize();
    middleware = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(middleware, 'listening');
    const { port } = middleware.address() as AddressInfo;
    jest.replaceProperty(
      ACTIVE_NETWORK,
      'websocketUrl',
      `ws://127.0.0.1:${port}`,
    );

    const module = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        AppService,
        CommunityFactoryService,
        WebSocketService,
        {
          provide: getRepositoryToken(SyncState),
          useValue: db.dataSource.getRepository(SyncState),
        },
        { provide: IndexerService, useValue: { getIsRunning: () => true } },
        { provide: getQueueToken(DELETE_OLD_TOKENS_QUEUE), useValue: {} },
        { provide: AeSdkService, useValue: {} },
        { provide: AePricingService, useValue: {} },
        { provide: CoinGeckoService, useValue: {} },
      ],
    }).compile();
    const connected = once(middleware, 'connection');
    app = module.createNestApplication();
    await app.init();
    await connected;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    middleware?.close();
    jest.restoreAllMocks();
    if (db) await db.drop();
  }, 60_000);

  it('GET /stats follows the stored sync state', async () => {
    expect(await stats()).toMatchObject({
      currentBlockNumber: 0,
      bclBlockNumber:
        BCL_FACTORY[ACTIVE_NETWORK.networkId].deployed_at_block_height ?? 0,
    });

    await db.dataSource.getRepository(SyncState).save({
      id: 'global',
      last_synced_height: 250,
      last_synced_hash: 'kh_tip',
      tip_height: 250,
      backward_synced_height: 200,
    } as SyncState);

    expect(await stats()).toMatchObject({
      mdwConnected: true,
      currentBlockNumber: 250,
      lastSyncedBlockNumber: 200,
      remainingBlocksToSync: 200,
    });
  });

  it('GET /factory and /contracts name the factory of the network', async () => {
    const { address } = BCL_FACTORY[ACTIVE_NETWORK.networkId];
    const server = app.getHttpServer();

    const factory = await request(server).get('/factory').expect(200);
    const contracts = await request(server).get('/contracts').expect(200);

    expect(factory.body.address).toBe(address);
    expect(contracts.body).toEqual([
      { contractId: address, description: 'Community Factory' },
    ]);
  });
});
