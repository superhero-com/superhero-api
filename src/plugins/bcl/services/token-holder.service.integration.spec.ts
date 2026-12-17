import 'dotenv/config';
import BigNumber from 'bignumber.js';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { BCL_FUNCTIONS } from '@/configs';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import tgrConfig from '@/token-gated-rooms/config/tgr.config';
import { TokenBalance } from '@/token-gated-rooms/entities/token-balance.entity';
import { TGR_BALANCE_CHANGED } from '@/token-gated-rooms/events';
import { BalanceIndexerService } from '@/token-gated-rooms/services/balance-indexer.service';
import { Token } from '@/tokens/entities/token.entity';
import { TokenHolder } from '@/tokens/entities/token-holders.entity';
import { TokenHolderService } from './token-holder.service';

const d = process.env.DB_HOST ? describe : describe.skip;

d('TokenHolderService.updateTokenHolder (integration)', () => {
  const HOLDER_ID = 'ak_buyer_ct_token';
  let db: IsolatedDb;
  let ds: DataSource;
  let service: TokenHolderService;
  const balanceChanged = jest.fn();

  const token = (holdersCount: number) =>
    ({
      sale_address: 'ct_sale',
      address: 'ct_token',
      holders_count: holdersCount,
    }) as Token;

  const buy = (hash: string, height: number) =>
    ({
      function: BCL_FUNCTIONS.buy,
      caller_id: 'ak_buyer',
      hash,
      block_height: height,
    }) as Tx;

  const insertHolderSql = `INSERT INTO token_holder (id, aex9_address, address, balance, last_tx_hash, block_number)
     VALUES ($1, 'ct_token', 'ak_buyer', '2000000000000000000', 'th_first', 10)`;

  const holders = () =>
    ds.query(`SELECT id, balance, last_tx_hash FROM token_holder`);

  const holdersCount = async () =>
    (await ds.getRepository(Token).findOneByOrFail({ sale_address: 'ct_sale' }))
      .holders_count;

  async function waitForLockWait(): Promise<boolean> {
    for (let i = 0; i < 200; i++) {
      const [{ waiting }] = await ds.query(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (waiting > 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      migrations: [],
      entities: [Token, TokenHolder, TokenBalance],
    });
    ds = db.dataSource;
    await ds.synchronize();
    const events = new EventEmitter2();
    events.on(TGR_BALANCE_CHANGED, balanceChanged);
    service = new TokenHolderService(
      ds.getRepository(TokenHolder),
      { update: jest.fn(), loadAndSaveTokenHoldersFromMdw: jest.fn() } as any,
      new BalanceIndexerService(
        ds.getRepository(Token),
        ds.getRepository(TokenBalance),
        events,
        tgrConfig(),
      ),
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    balanceChanged.mockClear();
    await ds.getRepository(TokenBalance).clear();
    await ds.query('DELETE FROM token_holder');
    await ds.query('DELETE FROM token');
    await ds.getRepository(Token).insert({
      ...token(0),
      name: 'Token',
      symbol: 'TKN',
    });
  });

  it.each([0, 3])(
    'applies community creation with volume %i',
    async (volume) => {
      await service.updateTokenHolder(
        token(0),
        { ...buy('th_create', 10), function: BCL_FUNCTIONS.create_community },
        new BigNumber(volume),
      );

      const row = await ds.getRepository(Token).findOneOrFail({
        where: { sale_address: 'ct_sale' },
        select: { holder_trade_version: true, holders_count: true },
      });
      const balances = await ds.getRepository(TokenBalance).find();
      if (volume === 0) {
        expect(await holders()).toEqual([]);
        expect(balances).toEqual([]);
        expect(row).toMatchObject({
          holder_trade_version: '0',
          holders_count: 0,
        });
        expect(balanceChanged).not.toHaveBeenCalled();
        return;
      }

      expect(await holders()).toEqual([
        {
          id: HOLDER_ID,
          balance: '3000000000000000000',
          last_tx_hash: 'th_create',
        },
      ]);
      expect(balances.map(({ balance }) => balance.toFixed())).toEqual([
        '3000000000000000000',
      ]);
      expect(row).toMatchObject({
        holder_trade_version: '1',
        holders_count: 1,
      });
      expect(balanceChanged).toHaveBeenCalledWith({
        tokenAddress: 'ct_token',
        holderAddress: 'ak_buyer',
      });
    },
  );

  it('adds a first buy to a holder row inserted under it instead of failing the trade', async () => {
    const blocker = ds.createQueryRunner();
    await blocker.connect();
    try {
      await blocker.startTransaction();
      await blocker.query(insertHolderSql, [HOLDER_ID]);

      // The uncommitted row is invisible to the lookup, so the service reaches
      // its insert, which has to wait for the blocker's outcome.
      const trade = ds.transaction((manager) =>
        service.updateTokenHolder(
          token(0),
          buy('th_second', 11),
          new BigNumber(3),
          manager,
        ),
      );
      const waited = await waitForLockWait();
      await blocker.commitTransaction();
      await trade;

      expect(waited).toBe(true);
    } finally {
      await blocker.release();
    }

    expect(await holders()).toEqual([
      {
        id: HOLDER_ID,
        balance: '5000000000000000000',
        last_tx_hash: 'th_second',
      },
    ]);
    expect(await holdersCount()).toBe(1);
  });

  it('applies two concurrent buys by one wallet one after the other', async () => {
    await ds.query(insertHolderSql, [HOLDER_ID]);
    const first = ds.createQueryRunner();
    await first.connect();
    try {
      await first.startTransaction();
      await service.updateTokenHolder(
        token(1),
        buy('th_second', 11),
        new BigNumber(3),
        first.manager,
      );

      // Without the row lock this reads the committed 2 and writes 2 + 4,
      // dropping the first buy.
      const second = ds.transaction((manager) =>
        service.updateTokenHolder(
          token(1),
          buy('th_third', 12),
          new BigNumber(4),
          manager,
        ),
      );
      const waited = await waitForLockWait();
      await first.commitTransaction();
      await second;

      expect(waited).toBe(true);
    } finally {
      await first.release();
    }

    expect(await holders()).toEqual([
      {
        id: HOLDER_ID,
        balance: '9000000000000000000',
        last_tx_hash: 'th_third',
      },
    ]);
  });

  it('adds a buy to an existing holder row without a caller transaction', async () => {
    await ds.query(insertHolderSql, [HOLDER_ID]);

    await service.updateTokenHolder(
      token(1),
      buy('th_second', 11),
      new BigNumber(3),
    );

    expect(await holders()).toEqual([
      {
        id: HOLDER_ID,
        balance: '5000000000000000000',
        last_tx_hash: 'th_second',
      },
    ]);
  });
});
