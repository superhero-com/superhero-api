import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { AePricingService } from '@/ae-pricing/ae-pricing.service';
import { CoinPrice } from '@/ae-pricing/entities/coin-price.entity';
import {
  BCL_FACTORY_ADDRESS,
  buyLog,
  loadFactoryContract,
  sellLog,
} from '@/test/harness/bcl-events';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import {
  installTransactionPriceColumns,
  NO_PRICE_JSON,
  priceJson,
  storedPriceJson,
  TEST_RATES,
} from '@/test/harness/transaction-prices';
import { TokenTradeEligibilityCounts } from '@/tokens/entities/token-trade-eligibility-counts.entity';
import { Token } from '@/tokens/entities/token.entity';
import { Transaction } from '../entities/transaction.entity';
import { TransactionService } from './transaction.service';

const d = process.env.DB_HOST ? describe : describe.skip;

const SALE = 'ct_sale';
const HOUR = 60 * 60 * 1000;

d('TransactionService.saveTransaction (integration)', () => {
  let db: IsolatedDb;
  let service: TransactionService;

  const call = (
    hash: string,
    fn: string,
    log: unknown[],
    { hoursAgo = 24, ...tx }: Record<string, any> = {},
  ) =>
    ({
      hash,
      blockHeight: 100,
      microTime: Date.now() - hoursAgo * HOUR,
      tx: {
        function: fn,
        contractId: SALE,
        callerId: 'ak_trader',
        returnType: 'ok',
        log,
        ...tx,
      },
    }) as any;

  const log = buyLog({
    amount: '3',
    volume: '20',
    supply: '100',
    reward: '7',
    price: ['0.1', '0.2'],
  });
  const buy = (hash: string, overrides?: object) =>
    call(hash, 'buy', log, overrides);
  const sell = (hash: string) =>
    call(
      hash,
      'sell',
      sellLog({
        amount: '1',
        volume: '5',
        supply: '120',
        price: ['0.2', '0.1'],
      }),
    );
  const create = (hash: string, contractId: string = BCL_FACTORY_ADDRESS) =>
    call(hash, 'create_community', log, {
      contractId,
      return: { value: [{ value: 'ct_dao' }, { value: SALE }] },
    });

  const transactions = () => db.dataSource.getRepository(Transaction);
  const storedHashes = async () =>
    (await transactions().find({ order: { tx_hash: 'ASC' } })).map(
      ({ tx_hash }) => tx_hash,
    );
  const tradeCount = async () =>
    (
      await db.dataSource
        .getRepository(TokenTradeEligibilityCounts)
        .findOneBy({ sale_address: SALE })
    )?.trade_count;

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Transaction, Token, TokenTradeEligibilityCounts, CoinPrice],
      migrations: [],
    });
    await db.dataSource.synchronize();
    await installTransactionPriceColumns(db.dataSource, { keepJson: true });
    await db.dataSource
      .getRepository(CoinPrice)
      .insert({ rates: TEST_RATES as any });

    const contract = await loadFactoryContract();
    service = new TransactionService(
      {
        loadFactory: async () => ({ contract }),
        getCurrentFactory: async () => ({ address: BCL_FACTORY_ADDRESS }),
      } as any,
      new AePricingService({} as any, db.dataSource.getRepository(CoinPrice)),
      {
        getToken: (sale_address: string) =>
          db.dataSource.getRepository(Token).findOneBy({ sale_address }),
        createTokenFromRawTransaction: async () => null,
      } as any,
      transactions(),
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query(
      'TRUNCATE transactions, token, token_trade_eligibility_counts',
    );
    await db.dataSource.getRepository(Token).insert({
      sale_address: SALE,
      factory_address: BCL_FACTORY_ADDRESS,
      name: 'REAL',
      symbol: 'REAL',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stores and returns a buy with its trader, amounts and prices in every currency', async () => {
    const trade = buy('th_buy');

    const returned = await service.saveTransaction(trade);

    const price = (ae: string) => JSON.parse(priceJson(ae));
    const [row] = await transactions().find();
    const expected = {
      tx_hash: 'th_buy',
      sale_address: SALE,
      tx_type: 'buy',
      block_height: 100,
      address: 'ak_trader',
      created_at: new Date(trade.microTime).toISOString(),
      verified: true,
      volume: '20',
      total_supply: '120',
      protocol_reward: '7',
      amount: price('3'),
      unit_price: price('0.15'),
      previous_buy_price: price('0.1'),
      buy_price: price('0.2'),
      // The price after the trade times the supply after it.
      market_cap: price('24'),
      sell_price: null,
    };
    expect(JSON.parse(JSON.stringify(row))).toEqual(expected);
    expect(JSON.parse(JSON.stringify(returned))).toEqual(expected);
    expect(await storedPriceJson(db.dataSource, 'th_buy')).toEqual(
      NO_PRICE_JSON,
    );
  });

  it('counts each trade once, however often it is replayed', async () => {
    for (const tx of [buy('th_1'), sell('th_2'), buy('th_1'), sell('th_2')]) {
      await expect(service.saveTransaction(tx)).resolves.toMatchObject({
        tx_hash: tx.hash,
      });
    }

    expect(await storedHashes()).toEqual(['th_1', 'th_2']);
    expect(await tradeCount()).toBe(2);
  });

  it('replaces an earlier create row of the sale and keeps its trades', async () => {
    await service.saveTransaction(create('th_create_old'));
    await service.saveTransaction(buy('th_buy'));

    await service.saveTransaction(create('th_create_new'));

    expect(await storedHashes()).toEqual(['th_buy', 'th_create_new']);
    // A creation is not a trade.
    expect(await tradeCount()).toBe(1);
  });

  it("does not let another contract's create_community touch a real sale", async () => {
    await service.saveTransaction(create('th_create'));

    await service.saveTransaction(create('th_forged', 'ct_attacker'));

    expect(await storedHashes()).toEqual(['th_create']);
  });

  it.each([
    ['a reverted call', () => buy('th_x', { returnType: 'revert' })],
    ['an unrelated function', () => call('th_x', 'transfer', [])],
    ['a sale no token exists for', () => buy('th_x', { contractId: 'ct_no' })],
    [
      'a create_community that returned nothing',
      () => {
        const tx = create('th_x');
        tx.tx.return.value = [];
        return tx;
      },
    ],
  ])('stores nothing for %s', async (_, tx) => {
    await expect(service.saveTransaction(tx())).resolves.toBeUndefined();

    expect(await storedHashes()).toEqual([]);
    expect(await tradeCount()).toBeUndefined();
  });

  it('leaves a trade unverified while recent, or while its events are unreadable', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    await service.saveTransaction(buy('th_recent', { hoursAgo: 4 }));
    await service.saveTransaction(buy('th_settled', { hoursAgo: 6 }));
    await service.saveTransaction(buy('th_unreadable', { log: [] }));

    const rows = await transactions().find({ order: { tx_hash: 'ASC' } });
    expect(rows.map((row) => [row.tx_hash, row.verified])).toEqual([
      ['th_recent', false],
      ['th_settled', true],
      ['th_unreadable', false],
    ]);
  });
});
