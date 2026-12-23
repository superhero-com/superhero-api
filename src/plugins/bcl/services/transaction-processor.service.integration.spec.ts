import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import BigNumber from 'bignumber.js';
import { DataSource } from 'typeorm';
import { Account } from '@/account/entities/account.entity';
import { AccountService } from '@/account/services/account.service';
import { AePricingService } from '@/ae-pricing/ae-pricing.service';
import { CoinPrice } from '@/ae-pricing/entities/coin-price.entity';
import { BCL_FACTORY } from '@/configs/contracts';
import { NETWORK_ID_MAINNET } from '@/configs/network';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import {
  createIsolatedDatabase,
  IsolatedDb,
  refuseWrites,
} from '@/test/harness/db';
import {
  installTransactionPriceColumns,
  NO_PRICE_JSON,
  priceJson,
  storedPriceJson,
  TEST_RATES,
} from '@/test/harness/transaction-prices';
import tgrConfig from '@/token-gated-rooms/config/tgr.config';
import { TokenBalance } from '@/token-gated-rooms/entities/token-balance.entity';
import { TGR_BALANCE_CHANGED } from '@/token-gated-rooms/events';
import { BalanceIndexerService } from '@/token-gated-rooms/services/balance-indexer.service';
import { TokenHolder } from '@/tokens/entities/token-holders.entity';
import { TokenTradeEligibilityCounts } from '@/tokens/entities/token-trade-eligibility-counts.entity';
import { Token } from '@/tokens/entities/token.entity';
import { Transaction } from '@/transactions/entities/transaction.entity';
import { SyncDirectionEnum } from '../../plugin.interface';
import { TokenHolderService } from './token-holder.service';
import { TokenService } from './token.service';
import { TransactionDataService } from './transaction-data.service';
import { TransactionPersistenceService } from './transaction-persistence.service';
import { TransactionProcessorService } from './transaction-processor.service';
import { TransactionsService } from './transactions.service';

const d = process.env.DB_HOST ? describe : describe.skip;

const { Live, Backward } = SyncDirectionEnum;
const FACTORY = BCL_FACTORY[NETWORK_ID_MAINNET];
const COLLECTION = Object.keys(FACTORY.collections)[0];
const TRADED_AT = 1_767_225_600_000;
const units = (amount: number) => `${BigInt(amount * 1000) * 10n ** 15n}`;

// 10 tokens for 2 AE, on top of a supply of 90; the price moves 0.1 → 0.3.
const PRICE_CHANGE = { name: 'PriceChange', args: [units(0.1), units(0.3)] };
const BUY_EVENTS = [
  { name: 'Mint', args: [null, units(1)] },
  { name: 'Buy', args: [units(2), null, units(90)] },
  PRICE_CHANGE,
  { name: 'Mint', args: [null, units(10)] },
];

/** Everything is real but the chain: decoded events and contract reads. */
d('TransactionProcessorService (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let service: TransactionProcessorService;
  let persistence: TransactionPersistenceService;
  let balanceIndexer: BalanceIndexerService;
  let decodedEvents: unknown[];
  // What another connection can see when each after-commit step runs.
  let visible: Record<string, number>;

  const tradeCount = () => ds.getRepository(Transaction).count();
  const recordVisible = async (step: string) => {
    visible[step] = await tradeCount();
  };

  const tx = (fields: Partial<Tx> = {}) =>
    ({
      hash: 'th_trade',
      function: 'buy',
      contract_id: 'ct_sale',
      caller_id: 'ak_trader',
      block_height: 500,
      micro_time: String(TRADED_AT),
      raw: { log: [] },
      ...fields,
    }) as Tx;
  const create = (fields: Partial<Tx> = {}) =>
    tx({
      hash: 'th_create',
      function: 'create_community',
      contract_id: FACTORY.address,
      caller_id: 'ak_creator',
      raw: {
        log: [],
        returnType: 'ok',
        arguments: [{ value: COLLECTION }, { value: 'HELLO' }],
        return: { value: [{ value: 'ct_dao' }, { value: 'ct_sale' }] },
      },
      ...fields,
    });

  const addToken = (fields: Partial<Token> = {}) =>
    ds.getRepository(Token).insert({
      sale_address: 'ct_sale',
      address: 'ct_aex9',
      name: 'HELLO',
      symbol: 'HELLO',
      factory_address: FACTORY.address,
      collection: COLLECTION,
      ...fields,
    } as any);
  const token = () =>
    ds.getRepository(Token).findOneBy({ sale_address: 'ct_sale' });
  const holders = async () =>
    (await ds.getRepository(TokenHolder).find()).map((holder) => [
      holder.address,
      holder.balance.toFixed(),
    ]);
  const tradeCounts = () =>
    ds.getRepository(TokenTradeEligibilityCounts).find({
      select: { sale_address: true, trade_count: true },
    });
  const hashes = async () =>
    (
      await ds.getRepository(Transaction).find({ order: { tx_hash: 'ASC' } })
    ).map(({ tx_hash }) => tx_hash);

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      migrations: [],
      entities: [
        Account,
        CoinPrice,
        Token,
        TokenBalance,
        TokenHolder,
        TokenTradeEligibilityCounts,
        Transaction,
      ],
    });
    ds = db.dataSource;
    await ds.synchronize();
    await installTransactionPriceColumns(ds, { keepJson: true });
    await ds.getRepository(CoinPrice).insert({ rates: TEST_RATES as any });

    const events = new EventEmitter2();
    events.on(TGR_BALANCE_CHANGED, () => {
      visible.balanceEvent = visible.priceRead;
    });
    balanceIndexer = new BalanceIndexerService(
      ds.getRepository(Token),
      ds.getRepository(TokenBalance),
      events,
      tgrConfig(),
    );
    const factoryService = {
      getCurrentFactory: async () => FACTORY,
      loadFactory: async () => ({
        contract: { $decodeEvents: () => decodedEvents },
      }),
    } as any;
    const tokensService = {
      getToken: async () => null,
      getTokeLivePrice: async () => {
        await recordVisible('priceRead');
        return { price: new BigNumber('0.3') };
      },
      markForRefresh: () => recordVisible('mark'),
      updateTokenTrendingScore: async () => undefined,
    } as any;
    persistence = new TransactionPersistenceService(
      new AccountService(
        ds.getRepository(Account),
        ds.getRepository(Transaction),
      ),
    );
    service = new TransactionProcessorService(
      {
        validateTransaction: async () => ({
          isValid: true,
          saleAddress: 'ct_sale',
        }),
      } as any,
      new TransactionDataService(
        new AePricingService({} as any, ds.getRepository(CoinPrice)),
      ),
      persistence,
      new TransactionsService(factoryService),
      new TokenService(
        ds.getRepository(Token),
        tokensService,
        factoryService,
        {} as any,
      ),
      new TokenHolderService(
        ds.getRepository(TokenHolder),
        tokensService,
        balanceIndexer,
      ),
      ds.getRepository(Transaction),
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    decodedEvents = BUY_EVENTS;
    visible = {};
    await ds.query(
      `TRUNCATE transactions, accounts, token, token_holder,
         ${ds.getMetadata(TokenBalance).tableName}, token_trade_eligibility_counts`,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('a live buy', () => {
    beforeEach(() => addToken());

    it('is stored with its amounts and prices in every currency', async () => {
      await service.processTransaction(tx(), Live);

      const price = (ae: string) => JSON.parse(priceJson(ae));
      const stored = await ds
        .getRepository(Transaction)
        .findOneByOrFail({ tx_hash: 'th_trade' });
      expect(stored).toMatchObject({
        sale_address: 'ct_sale',
        tx_type: 'buy',
        address: 'ak_trader',
        block_height: 500,
        created_at: new Date(TRADED_AT),
        amount: price('2'),
        unit_price: price('0.2'),
        previous_buy_price: price('0.1'),
        buy_price: price('0.3'),
        market_cap: price('30'),
      });
      expect(
        [stored.volume, stored.protocol_reward, stored.total_supply].map(
          Number,
        ),
      ).toEqual([10, 1, 100]);
      expect(await storedPriceJson(ds, 'th_trade')).toEqual(NO_PRICE_JSON);
    });

    it('moves the token cursor, its counters and price, the holder and the trader', async () => {
      await service.processTransaction(tx(), Live);

      expect(await token()).toMatchObject({
        last_tx_hash: 'th_trade',
        last_sync_block_height: 500,
        tx_count: 1,
        holders_count: 1,
      });
      expect((await token()).price.toFixed()).toBe('0.3');
      expect(await holders()).toEqual([['ak_trader', units(10)]]);
      expect(
        await ds.getRepository(Account).findOneBy({ address: 'ak_trader' }),
      ).toMatchObject({ total_tx_count: 1, total_buy_tx_count: 1 });
    });

    it('is visible to everyone before the price is read and the balance change announced', async () => {
      await service.processTransaction(tx(), Live);

      expect(visible).toEqual({ priceRead: 1, balanceEvent: 1 });
    });

    it('leaves nothing behind when a later write fails', async () => {
      jest
        .spyOn(balanceIndexer, 'applyDelta')
        .mockRejectedValueOnce(new Error('deadlock detected'));

      await expect(service.processTransaction(tx(), Live)).rejects.toThrow(
        'deadlock detected',
      );

      expect(await tradeCount()).toBe(0);
      expect(await holders()).toEqual([]);
      expect(await token()).toMatchObject({ last_tx_hash: null, tx_count: 0 });
      expect(visible).toEqual({});
    });

    it('keeps the row of the creation', async () => {
      await service.processTransaction(create(), Backward);
      await service.processTransaction(tx(), Live);

      expect(await hashes()).toEqual(['th_create', 'th_trade']);
    });
  });

  it('a backfilled trade is stored without moving the cursor, holders or price', async () => {
    await addToken({ last_tx_hash: 'th_newer', last_sync_block_height: 900 });

    await service.processTransaction(tx(), Backward);

    expect(await hashes()).toEqual(['th_trade']);
    expect(await token()).toMatchObject({
      last_tx_hash: 'th_newer',
      last_sync_block_height: 900,
      holders_count: 0,
    });
    expect(await holders()).toEqual([]);
    expect(visible).toEqual({});
  });

  // Once stored it would be skipped, and its counts stay wrong.
  it.each(['token', 'accounts', 'token_trade_eligibility_counts'])(
    'a trade that cannot be counted in %s is rejected, and counted by the retry',
    async (table) => {
      await addToken();
      const restore = await refuseWrites(ds, table);
      try {
        await expect(
          service.processTransaction(tx(), Backward),
        ).rejects.toThrow('write refused');
      } finally {
        await restore();
      }
      expect(await hashes()).toEqual([]);

      await service.processTransaction(tx(), Backward);

      expect(await hashes()).toEqual(['th_trade']);
      expect(await token()).toMatchObject({
        tx_count: 1,
        last_sync_tx_count: 1,
      });
      expect(
        await ds.getRepository(Account).findOneBy({ address: 'ak_trader' }),
      ).toMatchObject({ total_tx_count: 1, total_buy_tx_count: 1 });
      expect(await tradeCounts()).toEqual([
        { sale_address: 'ct_sale', trade_count: 1 },
      ]);
    },
  );

  it('a trade counts once towards eligibility, and a creation not at all', async () => {
    await service.processTransaction(create(), Backward);
    expect(await tradeCounts()).toEqual([]);

    await service.processTransaction(tx(), Backward);
    await service.processTransaction(tx(), Backward);
    await service.processTransaction(tx({ hash: 'th_second' }), Backward);

    expect(await tradeCounts()).toEqual([
      { sale_address: 'ct_sale', trade_count: 2 },
    ]);
    expect(await token()).toMatchObject({
      tx_count: 3,
      last_sync_tx_count: 3,
    });
  });

  it('a trade does not wait for work on another transaction', async () => {
    await addToken();
    const other = ds.createQueryRunner();
    await other.startTransaction();
    await persistence.lockTransaction('th_other', other.manager);

    const processing = service.processTransaction(tx(), Backward);
    try {
      const outcome = await Promise.race([
        processing.then(() => 'stored'),
        new Promise((resolve) => setTimeout(resolve, 2_000, 'waiting')),
      ]);
      expect(outcome).toBe('stored');
    } finally {
      await other.rollbackTransaction();
      await other.release();
      await processing;
    }
  });

  it('a trade of an unsupported collection is stored without holders or a price read', async () => {
    await addToken({ factory_address: 'ct_old', collection: 'OLD-ak_old' });

    const result = await service.processTransaction(tx(), Live);

    expect(result.isSupported).toBe(false);
    expect(await hashes()).toEqual(['th_trade']);
    expect(await holders()).toEqual([]);
    expect(visible).toEqual({});
  });

  // Rejecting parks the transaction for a retry; a stored row would keep zeros.
  it.each(['buy', 'sell'])(
    'a %s whose events are missing is rejected, not stored',
    async (fn) => {
      await addToken();
      decodedEvents = [];

      await expect(
        service.processTransaction(tx({ function: fn }), Live),
      ).rejects.toThrow(`Missing decoded events for ${fn}`);
      expect(await tradeCount()).toBe(0);
    },
  );

  describe('a creation', () => {
    it('stores a token nobody has seen and marks it for a full read', async () => {
      await service.processTransaction(create(), Backward);

      expect(await token()).toMatchObject({
        name: 'HELLO',
        creator_address: 'ak_creator',
        factory_address: FACTORY.address,
        create_tx_hash: 'th_create',
      });
      expect(await hashes()).toEqual(['th_create']);
      expect(visible).toEqual({ mark: 1 });
    });

    it('fills in what a token stored without its creation lacks', async () => {
      await addToken({ factory_address: null, collection: null });

      await service.processTransaction(create(), Backward);

      expect(await token()).toMatchObject({
        factory_address: FACTORY.address,
        creator_address: 'ak_creator',
        collection: COLLECTION,
        created_at: new Date(TRADED_AT),
      });
      expect(visible).toEqual({});
    });

    it('replaces an older creation row and recounts its account', async () => {
      await addToken();
      await service.processTransaction(
        create({ hash: 'th_stale', caller_id: 'ak_stale' }),
        Backward,
      );
      await service.processTransaction(tx({ caller_id: 'ak_stale' }), Backward);

      await service.processTransaction(create(), Backward);

      expect(await hashes()).toEqual(['th_create', 'th_trade']);
      expect(
        await ds.getRepository(Account).findOneBy({ address: 'ak_stale' }),
      ).toMatchObject({ total_tx_count: 1, total_created_tokens: 0 });
    });

    it('is rejected when the account of the row it replaces cannot be recounted, and the retry repairs it', async () => {
      await addToken();
      await service.processTransaction(
        create({ hash: 'th_stale', caller_id: 'ak_stale' }),
        Backward,
      );
      // Not its own account, which is new and so inserted.
      const restore = await refuseWrites(ds, 'accounts', 'UPDATE');
      try {
        await expect(
          service.processTransaction(create(), Backward),
        ).rejects.toThrow('write refused');
      } finally {
        await restore();
      }
      expect(await hashes()).toEqual(['th_stale']);

      await service.processTransaction(create(), Backward);

      expect(await hashes()).toEqual(['th_create']);
      expect(
        await ds.getRepository(Account).findOneBy({ address: 'ak_stale' }),
      ).toMatchObject({ total_tx_count: 0, total_created_tokens: 0 });
    });
  });
});
