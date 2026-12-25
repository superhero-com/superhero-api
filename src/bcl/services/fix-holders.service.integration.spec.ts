import 'dotenv/config';
import { Logger } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { FakeQueue } from '@/test/harness/fake-queue';
import { TokenHolder } from '@/tokens/entities/token-holders.entity';
import { Token } from '@/tokens/entities/token.entity';
import { FixHoldersService } from './fix-holders.service';

const d = process.env.DB_HOST ? describe : describe.skip;

d('FixHoldersService (integration)', () => {
  let db: IsolatedDb;
  let queue: FakeQueue<{ saleAddress: string }>;
  let service: FixHoldersService;
  let savedTimeout: string | undefined;

  const store = (
    ...tokens: [sale: string, supply: number, holders?: number][]
  ) =>
    db.dataSource.getRepository(Token).insert(
      tokens.map(([sale_address, supply, holders_count = 0]) => ({
        sale_address,
        name: sale_address,
        symbol: sale_address,
        total_supply: new BigNumber(supply),
        holders_count,
      })),
    );
  const queued = () => queue.waiting.map(({ saleAddress }) => saleAddress);

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      entities: [Token, TokenHolder],
      migrations: [],
    });
    await db.dataSource.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    savedTimeout = process.env.SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS;
    delete process.env.SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS;
    await db.dataSource.query('DELETE FROM token');
    queue = new FakeQueue();
    service = new FixHoldersService(
      db.dataSource.getRepository(Token),
      db.dataSource.getRepository(TokenHolder),
      queue as any,
    );
  });

  afterEach(() => {
    if (savedTimeout !== undefined) {
      process.env.SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS = savedTimeout;
    }
  });

  it('queues a holder sync for the tokens that have a supply but no holders', async () => {
    await store(
      ['ct_held', 1000, 1],
      ['ct_small', 9],
      ['ct_empty', 0],
      ['ct_large', 10],
    );

    await service.fixBrokenHolders();

    expect(queued()).toEqual(['ct_large', 'ct_small']);
  });

  it('queues the 20 largest at a time', async () => {
    await store(
      ...Array.from(
        { length: 21 },
        (_, i) => [`ct_${i + 1}`, i + 1] as [string, number],
      ),
    );

    await service.fixBrokenHolders();

    expect(queued()).toHaveLength(20);
    expect(queued()).not.toContain('ct_1');
  });

  it('queues a token once until its sync is over, however it ends', async () => {
    await store(['ct_sale', 1]);

    await service.fixBrokenHolders();
    await service.fixBrokenHolders();
    expect(queued()).toEqual(['ct_sale']);
    expect(queue.jobs[0].options).toMatchObject({
      attempts: 3,
      removeOnComplete: true,
      timeout: 180_000,
    });

    queue.failAll();
    await service.fixBrokenHolders();
    expect(queued()).toEqual(['ct_sale']);
  });

  it('starts when the app does, and only one run at a time', async () => {
    await store(['ct_sale', 1]);
    let adds = 0;
    let finish: () => void;
    const added = new Promise<void>((resolve) => {
      queue.onAdd = () => {
        adds++;
        resolve();
        return new Promise<void>((done) => (finish = done));
      };
    });

    service.onModuleInit();
    await added;
    await service.fixBrokenHolders();
    finish();

    expect(adds).toBe(1);
  });

  // It also runs unawaited at startup, where a rejection would end the process.
  it('runs again after the tokens could not be read', async () => {
    await store(['ct_sale', 1]);
    await db.dataSource.query('ALTER TABLE token RENAME TO token_away');
    try {
      await service.fixBrokenHolders();
    } finally {
      await db.dataSource.query('ALTER TABLE token_away RENAME TO token');
    }

    await service.fixBrokenHolders();

    expect(queued()).toEqual(['ct_sale']);
  });
});
