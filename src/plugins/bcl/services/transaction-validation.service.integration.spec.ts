import 'dotenv/config';
import BigNumber from 'bignumber.js';
import { Account } from '@/account/entities/account.entity';
import { AccountService } from '@/account/services/account.service';
import { AePricingService } from '@/ae-pricing/ae-pricing.service';
import { CoinPrice } from '@/ae-pricing/entities/coin-price.entity';
import { BCL_FUNCTIONS } from '@/configs';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import {
  installTransactionPriceColumns,
  TEST_RATES,
} from '@/test/harness/transaction-prices';
import { Token } from '@/tokens/entities/token.entity';
import { TokenTradeEligibilityCounts } from '@/tokens/entities/token-trade-eligibility-counts.entity';
import { Transaction } from '@/transactions/entities/transaction.entity';
import {
  PriceCalculations,
  TransactionDataService,
} from './transaction-data.service';
import { TransactionPersistenceService } from './transaction-persistence.service';
import { TransactionProcessorService } from './transaction-processor.service';
import { TransactionValidationService } from './transaction-validation.service';

/**
 * The BCL filter admits every `buy`/`sell`/`create_community` call on chain,
 * from any contract, so this gate is all that keeps a look-alike contract's
 * forged events out of prices, holders and PnL. Stored rows are written by the
 * production writer, so the repair check reads them back the way prod does.
 */
const d = process.env.DB_HOST ? describe : describe.skip;

const FACTORY = 'ct_factoryBcl1111111111111111111111111111111111111';
const SALE = 'ct_realSale111111111111111111111111111111111111111';
const IMPOSTOR = 'ct_impostor11111111111111111111111111111111111111';
const TRADER = 'ak_trader111111111111111111111111111111111111111';

type Call = {
  hash: string;
  fn: string;
  contract: string;
  args?: unknown[];
  returned?: unknown[];
  returnType?: string;
};

function call({
  hash,
  fn,
  contract,
  args = [],
  returned = [],
  returnType = 'ok',
}: Call): Tx {
  return {
    hash,
    type: 'ContractCallTx',
    function: fn,
    contract_id: contract,
    caller_id: TRADER,
    block_height: 900_000,
    micro_time: String(Date.UTC(2026, 0, 1)),
    raw: {
      returnType,
      arguments: args.map((value) => ({ type: 'contract', value })),
      return: { type: 'tuple', value: returned.map((value) => ({ value })) },
      log: [],
    },
  } as unknown as Tx;
}

d('BCL trade gate (integration)', () => {
  let db: IsolatedDb;
  let validation: TransactionValidationService;
  let dataService: TransactionDataService;
  let persistence: TransactionPersistenceService;

  const tokenRow = () =>
    db.dataSource.getRepository(Token).findOneBy({ sale_address: SALE });

  const transactionCount = async () =>
    Number(
      (await db.dataSource.query('SELECT count(*) AS n FROM transactions'))[0]
        .n,
    );

  /** Price and persist a trade exactly as the BCL processor does. */
  async function store(
    hash: string,
    parsed: { amount: string; volume: string; supply?: string },
    {
      minutesAgo = 5,
      prices = {},
    }: { minutesAgo?: number; prices?: Partial<PriceCalculations> } = {},
  ) {
    const tx = call({ hash, fn: BCL_FUNCTIONS.buy, contract: SALE });
    tx.micro_time = String(Date.now() - minutesAgo * 60_000);
    const parsedData = {
      amount: new BigNumber(parsed.amount),
      volume: new BigNumber(parsed.volume),
      total_supply: new BigNumber(parsed.supply ?? '1000'),
      protocol_reward: new BigNumber(0),
      _should_revalidate: false,
    };
    const txData = await dataService.prepareTransactionData(
      SALE,
      tx,
      parsedData,
      { ...dataService.calculatePrices(tx, parsedData), ...prices },
    );
    await db.dataSource.transaction((manager) =>
      persistence.saveTransaction(txData, manager),
    );
  }

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [
        Transaction,
        Token,
        TokenTradeEligibilityCounts,
        Account,
        CoinPrice,
      ],
      migrations: [],
    });
    await db.dataSource.synchronize();
    await installTransactionPriceColumns(db.dataSource);
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query(
      'TRUNCATE transactions, token, token_trade_eligibility_counts, accounts, coin_prices',
    );
    await db.dataSource
      .getRepository(CoinPrice)
      .insert({ rates: TEST_RATES as any });
    await db.dataSource.getRepository(Token).insert({
      sale_address: SALE,
      factory_address: FACTORY,
      name: 'REAL',
      symbol: 'REAL',
    });

    const factory = { getCurrentFactory: async () => ({ address: FACTORY }) };
    validation = new TransactionValidationService(
      db.dataSource.getRepository(Transaction),
      db.dataSource.getRepository(Token),
      factory as any,
    );
    jest.spyOn((validation as any).logger, 'warn').mockImplementation(() => {});
    dataService = new TransactionDataService(
      new AePricingService({} as any, db.dataSource.getRepository(CoinPrice)),
    );
    persistence = new TransactionPersistenceService(
      new AccountService(
        db.dataSource.getRepository(Account),
        db.dataSource.getRepository(Transaction),
      ),
    );
  });

  describe('admits genuine calls', () => {
    it.each([BCL_FUNCTIONS.buy, BCL_FUNCTIONS.sell])(
      'a %s on a known sale contract',
      async (fn) => {
        await expect(
          validation.validateTransaction(
            call({ hash: `th_${fn}`, fn, contract: SALE }),
          ),
        ).resolves.toEqual({ isValid: true, saleAddress: SALE });
      },
    );

    it('a create_community on the current factory, keyed by the sale it returns', async () => {
      const created = 'ct_newSale1111111111111111111111111111111111111111';

      await expect(
        validation.validateTransaction(
          call({
            hash: 'th_create',
            fn: BCL_FUNCTIONS.create_community,
            contract: FACTORY,
            args: ['WORDS', 'NEWTOKEN'],
            returned: ['ct_dao', created],
          }),
        ),
      ).resolves.toEqual({ isValid: true, saleAddress: created });
    });
  });

  it('finds the sale in the first argument when the call names no contract', async () => {
    const tx = call({
      hash: 'th_no_contract',
      fn: BCL_FUNCTIONS.buy,
      contract: undefined,
      args: [SALE],
    });

    await expect(validation.validateTransaction(tx)).resolves.toEqual({
      isValid: true,
      saleAddress: SALE,
    });
    tx.raw.arguments = [{ type: 'int', value: 5 }];
    await expect(validation.validateTransaction(tx)).resolves.toEqual({
      isValid: false,
      saleAddress: null,
    });
  });

  describe('turns away forged or failed calls', () => {
    it('a create_community that returned no sale', async () => {
      await expect(
        validation.validateTransaction(
          call({
            hash: 'th_no_sale',
            fn: BCL_FUNCTIONS.create_community,
            contract: FACTORY,
            returned: ['ct_dao'],
          }),
        ),
      ).resolves.toEqual({ isValid: false, saleAddress: null });
    });

    it.each([BCL_FUNCTIONS.buy, BCL_FUNCTIONS.sell])(
      'a %s on a look-alike contract, even when it names the real sale',
      async (fn) => {
        await expect(
          validation.validateTransaction(
            call({ hash: 'th_fake', fn, contract: IMPOSTOR, args: [SALE] }),
          ),
        ).resolves.toEqual({ isValid: false, saleAddress: null });
      },
    );

    it('a create_community on another contract that returns a real sale', async () => {
      await expect(
        validation.validateTransaction(
          call({
            hash: 'th_fake_create',
            fn: BCL_FUNCTIONS.create_community,
            contract: IMPOSTOR,
            args: ['WORDS', 'REAL'],
            returned: ['ct_dao', SALE],
          }),
        ),
      ).resolves.toEqual({ isValid: false, saleAddress: null });
    });

    it.each(['revert', 'error'])(
      'a trade whose call ended in %s',
      async (returnType) => {
        await expect(
          validation.validateTransaction(
            call({
              hash: 'th_failed',
              fn: BCL_FUNCTIONS.buy,
              contract: SALE,
              returnType,
            }),
          ),
        ).resolves.toEqual({ isValid: false, saleAddress: null });
      },
    );

    it('a call to any other entrypoint of the sale contract', async () => {
      await expect(
        validation.validateTransaction(
          call({ hash: 'th_other', fn: 'transfer', contract: SALE }),
        ),
      ).resolves.toEqual({ isValid: false, saleAddress: null });
    });

    it('leaves no trace when the processor is handed forged trades', async () => {
      const unreachable = new Proxy(
        {},
        {
          get: (_target, method) => () => {
            throw new Error(`forged trade reached ${String(method)}`);
          },
        },
      );
      const processor = new TransactionProcessorService(
        validation,
        dataService,
        persistence,
        unreachable as any,
        unreachable as any,
        unreachable as any,
        db.dataSource.getRepository(Transaction),
      );
      const before = await tokenRow();

      for (const forged of [
        call({ hash: 'th_f1', fn: BCL_FUNCTIONS.buy, contract: IMPOSTOR }),
        call({ hash: 'th_f2', fn: BCL_FUNCTIONS.sell, contract: IMPOSTOR }),
        call({
          hash: 'th_f3',
          fn: BCL_FUNCTIONS.create_community,
          contract: IMPOSTOR,
          args: ['WORDS', 'REAL'],
          returned: ['ct_dao', SALE],
        }),
      ]) {
        await expect(
          processor.processTransaction(forged, 'live' as any),
        ).resolves.toBeNull();
      }

      expect(await transactionCount()).toBe(0);
      expect(await tokenRow()).toEqual(before);
    });
  });

  describe('replays of stored trades', () => {
    it('skips a trade already stored with sound data', async () => {
      await store('th_sound', { amount: '2.5', volume: '100' });

      await expect(
        validation.validateTransaction(
          call({ hash: 'th_sound', fn: BCL_FUNCTIONS.buy, contract: SALE }),
        ),
      ).resolves.toEqual({ isValid: false, saleAddress: null });
    });

    it.each([
      ['a zero amount', { amount: '0', volume: '100' }],
      ['a zero volume', { amount: '2.5', volume: '0' }],
      ['NaN prices (0 AE for 0 tokens)', { amount: '0', volume: '0' }],
    ])(
      're-admits an unverified trade stored with %s, so it gets repaired',
      async (_label, parsed) => {
        await store('th_broken', parsed);

        await expect(
          validation.validateTransaction(
            call({ hash: 'th_broken', fn: BCL_FUNCTIONS.buy, contract: SALE }),
          ),
        ).resolves.toEqual({ isValid: true, saleAddress: SALE });
      },
    );

    it('re-admits an unverified trade whose PriceChange decoded to NaN', async () => {
      await store(
        'th_nan_price',
        { amount: '2.5', volume: '100' },
        {
          prices: {
            _previous_buy_price: new BigNumber(NaN),
            _buy_price: new BigNumber(NaN),
            _market_cap: new BigNumber(NaN),
          },
        },
      );

      await expect(
        validation.validateTransaction(
          call({ hash: 'th_nan_price', fn: BCL_FUNCTIONS.buy, contract: SALE }),
        ),
      ).resolves.toEqual({ isValid: true, saleAddress: SALE });
    });

    it('keeps a broken-looking trade once it is verified', async () => {
      // Older than the 5-hour window, so the writer stores it as verified.
      await store(
        'th_verified',
        { amount: '0', volume: '0' },
        { minutesAgo: 6 * 60 },
      );

      await expect(
        validation.validateTransaction(
          call({ hash: 'th_verified', fn: BCL_FUNCTIONS.buy, contract: SALE }),
        ),
      ).resolves.toEqual({ isValid: false, saleAddress: null });
    });
  });
});
