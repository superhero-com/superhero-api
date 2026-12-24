import 'dotenv/config';
import BigNumber from 'bignumber.js';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource, QueryRunner, Repository } from 'typeorm';
import { TransactionPriceColumns1718900000048 } from '@/migrations/1718900000048-TransactionPriceColumns';
import { TransactionPriceJsonOptional1798012800000 } from '@/migrations/1798012800000-TransactionPriceJsonOptional';
import { REFRESH_ALL_TOKEN_PERFORMANCE_SQL } from '@/tokens/utils/token-performance-sql.util';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import {
  NO_PRICE_JSON,
  priceJson,
  storedPriceJson,
  TEST_RATES,
} from '@/test/harness/transaction-prices';
import { CurrencyRates } from '@/utils/types';
import {
  PRICE_COLUMNS,
  priceJsonSql,
  toTransactionResponseRow,
  TRANSACTION_PRICE_FIELDS,
  tradePriceColumns,
} from '../utils/transaction-prices';
import { Transaction } from './transaction.entity';

const d = process.env.DB_HOST ? describe : describe.skip;

const SNAPSHOT_RATES = { ...TEST_RATES, usd: 0.00421, xau: 1.1e-6 };
const LEGACY_FIELDS = [
  'tx_hash',
  'sale_address',
  'tx_type',
  'block_height',
  'verified',
  'address',
  'volume',
  'protocol_reward',
  'amount',
  'unit_price',
  'previous_buy_price',
  'buy_price',
  'sell_price',
  'total_supply',
  'market_cap',
  'created_at',
];

interface LegacyRow {
  hash: string;
  type?: string;
  volume?: string;
  prices: Partial<Record<(typeof PRICE_COLUMNS)[number], string | null>>;
  createdAt?: string;
}

// Built with BigNumber the way the BCL plugin builds them.
const amount = new BigNumber('20.435672688958921094');
const volume = new BigNumber('123456.789');
const buyPrice = new BigNumber('0.0000204028518534');
const supply = new BigNumber('1004571.123456789012345678');
const tradePrices = (rates?: Record<string, number>) => ({
  amount: priceJson(amount.toString(), rates),
  unit_price: priceJson(amount.div(volume).toString(), rates),
  previous_buy_price: priceJson('0.000016521705791145', rates),
  buy_price: priceJson(buyPrice.toString(), rates),
  market_cap: priceJson(buyPrice.times(supply).toString(), rates),
});
const trade = tradePrices();
const createPrices = (rates?: Record<string, number>) => ({
  amount: priceJson('0', rates),
  unit_price: priceJson('NaN'),
  previous_buy_price: priceJson('NaN'),
  buy_price: priceJson('NaN'),
  market_cap: priceJson('NaN'),
});
// Writers before 2026-04 multiplied by currencies the snapshot lacked: NaN.
const USD_ONLY = { usd: TEST_RATES.usd };

const ROWS: LegacyRow[] = [
  { hash: 'th_trade', volume: volume.toString(), prices: trade },
  {
    hash: 'th_create',
    type: 'create_community',
    volume: '0',
    createdAt: '2025-06-01T12:00:00Z',
    prices: createPrices(),
  },
  {
    // Older than every snapshot, as trades before coin_prices existed are.
    hash: 'th_before_snapshots',
    type: 'create_community',
    volume: '0',
    createdAt: '2024-12-01T00:00:00Z',
    prices: createPrices(),
  },
  { hash: 'th_incomplete_snapshot', prices: tradePrices(USD_ONLY) },
  { hash: 'th_empty_snapshot', prices: tradePrices({}) },
  {
    hash: 'th_create_incomplete',
    type: 'create_community',
    volume: '0',
    createdAt: '2025-06-01T12:00:00Z',
    prices: createPrices(USD_ONLY),
  },
  {
    // Rates come from the first column with an amount to divide by.
    hash: 'th_zero_amount',
    prices: {
      amount: priceJson('0'),
      unit_price: priceJson('NaN'),
      previous_buy_price: priceJson('0.000012'),
      buy_price: priceJson('0.000013'),
      market_cap: priceJson('13'),
    },
  },
  {
    hash: 'th_no_rates',
    prices: {
      amount: priceJson('5', null),
      unit_price: priceJson('0.5', null),
      previous_buy_price: priceJson('0.4', null),
      buy_price: priceJson('0.6', null),
      market_cap: priceJson('600', null),
    },
  },
  {
    hash: 'th_extremes',
    volume: '0',
    prices: {
      amount: priceJson('3'),
      unit_price: priceJson(new BigNumber(3).div(0).toString()),
      previous_buy_price: priceJson('1e-12'),
      buy_price: priceJson('0.000000123'),
      market_cap: priceJson('1.5e+21'),
    },
  },
  {
    // A 17-digit rate (a JS double) on a whole AE amount.
    hash: 'th_long_rate',
    prices: Object.fromEntries(
      PRICE_COLUMNS.map((column) => [
        column,
        priceJson('1000', { ...TEST_RATES, usd: 0.1 + 0.2 }),
      ]),
    ),
  },
  {
    hash: 'th_old_nulls',
    prices: {
      amount: priceJson('2'),
      unit_price: priceJson('2'),
      previous_buy_price: null,
      buy_price: priceJson('2'),
      market_cap: null,
    },
  },
];

const LEGACY_ONLY: LegacyRow[] = [
  {
    hash: 'th_mixed_rates',
    prices: {
      ...trade,
      buy_price: priceJson(buyPrice.toString(), SNAPSHOT_RATES),
    },
  },
];

// Casts dropped: rebuilding from pg_get_indexdef can deparse a predicate's
// casts differently, e.g. tx_type IN ('buy', 'sell').
async function indexDefinitions(ds: DataSource): Promise<string[]> {
  const rows: Array<{ indexdef: string }> = await ds.query(
    `SELECT indexdef FROM pg_indexes WHERE tablename = 'transactions'
       AND indexname <> 'IDX_TRANSACTION_SALE_ADDRESS_BUY_PRICE_AE'
     ORDER BY indexname`,
  );
  return rows.map((row) =>
    row.indexdef.replace(/::[a-z ]+(\[\])?|[()]/g, '').replace(/\s+/g, ' '),
  );
}

// Writes a trade as releases before migration 1798012800000 do: json only.
async function storeLegacy(ds: DataSource, row: LegacyRow): Promise<void> {
  const price = (column: (typeof PRICE_COLUMNS)[number]) =>
    row.prices[column] === undefined ? priceJson('1') : row.prices[column];
  await ds.query(
    `INSERT INTO transactions
       (tx_hash, sale_address, tx_type, block_height, address, volume,
        amount, unit_price, previous_buy_price, buy_price, market_cap, created_at)
     VALUES ($1, 'ct_sale', $2, 1, 'ak_trader', $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (tx_hash) DO UPDATE SET
       ${PRICE_COLUMNS.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`,
    [
      row.hash,
      row.type ?? 'buy',
      row.volume ?? '1',
      ...PRICE_COLUMNS.map(price),
      row.createdAt ?? '2026-12-01T00:00:00Z',
    ],
  );
}

d('transactions price columns', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let runner: QueryRunner;
  let repository: Repository<Transaction>;
  let columnsAfterDown: string[];
  let functionsAfterDown: number;
  let indexesAfterDown: string[];

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Transaction],
      migrations: [__dirname + '/../../migrations/*.ts'],
    });
    ds = db.dataSource;
    await ds.runMigrations();
    runner = ds.createQueryRunner();

    // Back to json only, then up() again over rows written before it.
    await new TransactionPriceJsonOptional1798012800000().down(runner);
    await new TransactionPriceColumns1718900000048().down(runner);
    columnsAfterDown = (
      await ds.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'transactions'`,
      )
    ).map((row: { column_name: string }) => row.column_name);
    [{ functionsAfterDown }] = await ds.query(
      `SELECT count(*)::int AS "functionsAfterDown" FROM pg_proc WHERE proname IN
        ('bignumber_text', 'transaction_price_json', 'transaction_price_numeric',
         'transactions_fallback_rates', 'transactions_slow_rates', 'transactions_sync_price_columns')`,
    );
    indexesAfterDown = await indexDefinitions(ds);
    // The incomplete snapshot is nearest to th_create but must be skipped.
    await ds.query(
      `INSERT INTO coin_prices (rates, created_at) VALUES ($1, '2025-05-31T12:00:00Z'),
         ('{"usd":0.5}', '2025-06-01T13:00:00Z'), ($2, '2025-06-03T00:00:00Z')`,
      [JSON.stringify(SNAPSHOT_RATES), JSON.stringify(TEST_RATES)],
    );
    for (const row of [...ROWS, ...LEGACY_ONLY]) {
      await storeLegacy(ds, row);
    }
    await new TransactionPriceColumns1718900000048().up(runner);
    await new TransactionPriceJsonOptional1798012800000().up(runner);
    repository = ds.getRepository(Transaction);
  }, 120_000);

  afterAll(async () => {
    await runner?.release();
    if (db) await db.drop();
  }, 60_000);

  // Every test starts from the trades stored before the migrations.
  afterEach(async () => {
    await ds.query('DELETE FROM transactions WHERE tx_hash <> ALL($1)', [
      [...ROWS, ...LEGACY_ONLY].map((row) => row.hash),
    ]);
  });

  const storedJson = (hash: string) => storedPriceJson(ds, hash);

  it('down() removes every column and function it added', async () => {
    expect(columnsAfterDown).toEqual(
      expect.not.arrayContaining([...TRANSACTION_PRICE_FIELDS]),
    );
    expect(functionsAfterDown).toBe(0);
  });

  it('rebuilds every index it drops for the backfill, unchanged', async () => {
    expect(indexesAfterDown.length).toBeGreaterThan(5);
    expect(await indexDefinitions(ds)).toEqual(indexesAfterDown);
  });

  it.each(ROWS.map((row) => row.hash))(
    'backfills %s so every price object rebuilds byte for byte',
    async (hash) => {
      const [row] = await ds.query(
        `SELECT ${PRICE_COLUMNS.map(
          (c) =>
            `${c}::text AS ${c}, ${priceJsonSql('t', c)}::text AS ${c}_rebuilt`,
        ).join(', ')} FROM transactions t WHERE tx_hash = $1`,
        [hash],
      );
      for (const column of PRICE_COLUMNS) {
        expect(row[`${column}_rebuilt`]).toBe(row[column]);
      }
    },
  );

  const ratesOf = (hashes: string[]) =>
    ds.query(
      `SELECT tx_hash, rate_usd, rate_eur, rate_xau FROM transactions
       WHERE tx_hash = ANY($1) ORDER BY tx_hash`,
      [hashes],
    );

  it('takes the rates of the nearest complete snapshot when only 0 and NaN carry a currency', async () => {
    const snapshot = {
      rate_usd: '0.00421',
      rate_eur: '0.0031732',
      rate_xau: '0.0000011',
    };
    expect(await ratesOf(['th_before_snapshots', 'th_create'])).toEqual([
      { tx_hash: 'th_before_snapshots', ...snapshot },
      { tx_hash: 'th_create', ...snapshot },
    ]);
  });

  it('keeps NaN as the rate of a currency the snapshot lacked', async () => {
    const lacked = { rate_eur: 'NaN', rate_xau: 'NaN' };
    expect(
      await ratesOf([
        'th_create_incomplete',
        'th_empty_snapshot',
        'th_incomplete_snapshot',
      ]),
    ).toEqual([
      // Its 0 amount needs a rate for usd: the snapshot's.
      { tx_hash: 'th_create_incomplete', rate_usd: '0.00421', ...lacked },
      { tx_hash: 'th_empty_snapshot', rate_usd: 'NaN', ...lacked },
      {
        tx_hash: 'th_incomplete_snapshot',
        rate_usd: String(TEST_RATES.usd),
        ...lacked,
      },
    ]);
  });

  it('loads entities with the stored price objects and the old response shape', async () => {
    for (const { hash } of ROWS) {
      const entity = await repository.findOneByOrFail({ tx_hash: hash });
      const stored = await storedJson(hash);
      for (const column of PRICE_COLUMNS) {
        // As text: key order is part of the response.
        expect(
          entity[column] === null ? null : JSON.stringify(entity[column]),
        ).toBe(stored[column]);
      }
      expect(Object.keys(entity.toJSON())).toEqual(LEGACY_FIELDS);
    }
  });

  it('rebuilds raw rows for by-hash in their old column order', async () => {
    const [raw] = await ds.query(
      `SELECT * FROM transactions WHERE tx_hash = 'th_trade'`,
    );
    const response = toTransactionResponseRow(raw);
    expect(Object.keys(response)).toEqual(
      Object.keys(raw).filter((key) => !TRANSACTION_PRICE_FIELDS.includes(key)),
    );
    for (const column of PRICE_COLUMNS) {
      expect(JSON.stringify(response[column])).toBe(
        JSON.stringify(raw[column]),
      );
    }
  });

  const baseRow = (tx_hash: string) => ({
    tx_hash,
    sale_address: 'ct_sale',
    tx_type: 'buy',
    block_height: 2,
    address: 'ak_trader',
    volume: new BigNumber(1),
    protocol_reward: new BigNumber(0),
    total_supply: new BigNumber(1),
    created_at: new Date(),
  });
  const samePrice = (ae: string) =>
    Object.fromEntries(
      PRICE_COLUMNS.map((c) => [c, new BigNumber(ae)]),
    ) as Record<(typeof PRICE_COLUMNS)[number], BigNumber>;
  const everyColumn = (json: string) =>
    Object.fromEntries(PRICE_COLUMNS.map((c) => [c, json]));
  const storeTrade = (
    hash: string,
    prices: Record<(typeof PRICE_COLUMNS)[number], BigNumber>,
    rates: Record<string, number> | null,
    trades = repository,
  ) =>
    trades.upsert(
      {
        ...baseRow(hash),
        ...tradePriceColumns(prices, rates as CurrencyRates),
      },
      { conflictPaths: ['tx_hash'] },
    );

  it.each([
    ['th_new', '7.5', TEST_RATES],
    ['th_new_small', '1.23e-9', TEST_RATES],
    // No other column has a price to take the rates from.
    ['th_new_unpriced', 'NaN', SNAPSHOT_RATES],
    ['th_new_no_rates', '7.5', null],
  ])(
    'stores %s without json and loads the same response',
    async (hash, ae, rates) => {
      await storeTrade(hash, samePrice(ae), rates);

      expect(await storedJson(hash)).toEqual(NO_PRICE_JSON);
      const entity = await repository.findOneByOrFail({ tx_hash: hash });
      for (const column of PRICE_COLUMNS) {
        expect(JSON.stringify(entity[column])).toBe(priceJson(ae, rates));
      }
      expect(entity.rate_usd).toBe(rates ? String(rates.usd) : null);
      expect(Object.keys(entity.toJSON())).toEqual(LEGACY_FIELDS);
    },
  );

  it('gives a re-processed trade its new prices, whatever json it still has', async () => {
    await storeLegacy(ds, { hash: 'th_again', prices: trade });

    await storeTrade('th_again', samePrice('7.5'), SNAPSHOT_RATES);

    const entity = await repository.findOneByOrFail({ tx_hash: 'th_again' });
    for (const column of PRICE_COLUMNS) {
      expect(JSON.stringify(entity[column])).toBe(
        priceJson('7.5', SNAPSHOT_RATES),
      );
    }
  });

  // What a rollback of the release that drops the json columns runs on.
  it('stores and loads a trade once the json columns are gone', async () => {
    await runner.startTransaction();
    try {
      await runner.query(
        'DROP TRIGGER "transactions_sync_price_columns" ON transactions',
      );
      await runner.query(
        `ALTER TABLE transactions ${PRICE_COLUMNS.map((c) => `DROP COLUMN ${c}`).join(', ')}`,
      );
      const trades = runner.manager.getRepository(Transaction);

      await storeTrade('th_no_json', samePrice('7.5'), TEST_RATES, trades);

      const entity = await trades.findOneByOrFail({ tx_hash: 'th_no_json' });
      const [raw] = await runner.query(
        `SELECT * FROM transactions WHERE tx_hash = 'th_no_json'`,
      );
      for (const loaded of [entity, toTransactionResponseRow(raw)]) {
        for (const column of PRICE_COLUMNS) {
          expect(JSON.stringify(loaded[column])).toBe(priceJson('7.5'));
        }
      }
    } finally {
      await runner.rollbackTransaction();
    }
  });

  // How the previous release writes a trade, should it be rolled back to.
  it('still fills the columns from json on insert and on an upsert', async () => {
    const store = async (prices: LegacyRow['prices']) => {
      await storeLegacy(ds, { hash: 'th_live', prices });
      return repository.findOneByOrFail({ tx_hash: 'th_live' });
    };

    let entity = await store(everyColumn(priceJson('7.5')));
    expect(entity.rate_usd).toBe(String(TEST_RATES.usd));
    expect(entity.buy_price).toEqual(JSON.parse(priceJson('7.5')));

    // A re-processed trade is priced at the rates of the second pass.
    entity = await store(everyColumn(priceJson('7.5', SNAPSHOT_RATES)));
    expect(entity.rate_usd).toBe(String(SNAPSHOT_RATES.usd));
    expect(entity.buy_price).toEqual(
      JSON.parse(priceJson('7.5', SNAPSHOT_RATES)),
    );

    // Re-priced as 0 / NaN only: the rates come from the nearest snapshot,
    // not from the row's earlier values.
    entity = await store({
      ...everyColumn(priceJson('NaN')),
      amount: priceJson('0'),
    });
    expect(entity.rate_usd).toBe(String(TEST_RATES.usd));
    expect(entity.amount_ae).toBe('0');
  });

  it('check script reports only the prices that would be lost', async () => {
    const plain = (ae: string) =>
      JSON.stringify(
        Object.fromEntries([
          ['ae', ae],
          ...Object.entries(TEST_RATES).map(([code, rate]) => [
            code,
            new BigNumber(ae).times(rate).toFixed(),
          ]),
        ]),
      );
    const unpriced = JSON.stringify({
      ae: 'NaN',
      ...Object.fromEntries(Object.keys(TEST_RATES).map((c) => [c, null])),
    });
    for (const [hash, prices] of [
      ['th_plain_notation', everyColumn(plain('0.0001'))],
      ['th_ae_only', everyColumn('{"ae":"2"}')],
      // As stored for a token created without a first buy, in May 2026.
      ['th_null_for_nan', { ...everyColumn(unpriced), amount: priceJson('0') }],
    ] as const) {
      await storeLegacy(ds, { hash, prices });
    }
    // Corrupted after the trigger ran, each in another way.
    await storeLegacy(ds, { hash: 'th_lost_rate', prices: trade });
    await ds.query(
      `UPDATE transactions SET rate_usd = NULL WHERE tx_hash = 'th_lost_rate'`,
    );
    await storeLegacy(ds, { hash: 'th_lost_price', prices: trade });
    await ds.query(
      `UPDATE transactions SET market_cap_ae = NULL WHERE tx_hash = 'th_lost_price'`,
    );
    // Stored without json, so nothing else holds the lost price.
    await storeTrade('th_lost_number', samePrice('7.5'), TEST_RATES);
    await ds.query(
      `UPDATE transactions SET buy_price_ae = NULL WHERE tx_hash = 'th_lost_number'`,
    );

    const script = readFileSync(
      join(__dirname, '../../../scripts/check-transaction-price-columns.sql'),
      'utf8',
    );
    const select = script.slice(
      script.indexOf('WITH cells'),
      script.lastIndexOf(';', script.indexOf('ROLLBACK')),
    );
    const rows: Array<{
      column_name: string;
      outcome: string;
      cells: string;
      examples: string[] | null;
    }> = await ds.query(select);
    const of = (outcome: string) =>
      Object.fromEntries(
        rows
          .filter((row) => row.outcome === outcome)
          .map((row) => [
            row.column_name,
            outcome === 'differs' ? row.examples.sort() : Number(row.cells),
          ]),
      );
    expect(of('differs')).toEqual({
      amount: ['th_lost_rate'],
      unit_price: ['th_lost_rate'],
      previous_buy_price: ['th_lost_rate'],
      buy_price: ['th_lost_number', 'th_lost_rate', 'th_mixed_rates'],
      market_cap: ['th_lost_price', 'th_lost_rate'],
    });
    expect(of('reformatted')).toEqual({
      amount: 2,
      unit_price: 3,
      previous_buy_price: 3,
      buy_price: 3,
      market_cap: 3,
    });
    expect(of('numbers_only')).toEqual({
      amount: 1,
      unit_price: 1,
      previous_buy_price: 1,
      market_cap: 1,
    });
  });

  it('formats numerics in SQL exactly as BigNumber#toJSON does', async () => {
    const values = [
      '0',
      '1',
      '-1',
      '0.1',
      '1e-7',
      '1.5e-7',
      '9.99e-8',
      '0.000001',
      '0.0000012345',
      '1e20',
      '1e21',
      '1.2345e21',
      '-1.2345e21',
      '123456789012345678901234.5',
      '0.0703927181443878996003924',
      '7.027966349422164e-8',
      'NaN',
      'Infinity',
      '-Infinity',
    ];
    const rows: Array<{ value: string; text: string }> = await ds.query(
      `SELECT value, bignumber_text(value::numeric) AS text FROM unnest($1::text[]) value`,
      [values],
    );
    for (const { value, text } of rows) {
      expect(text).toBe(new BigNumber(value).toJSON());
    }
  });

  it('leaves the columns and index alone under DB_SYNC=true', async () => {
    const { upQueries } = await ds.driver.createSchemaBuilder().log();
    const touched = upQueries
      .map((query) => query.query)
      .filter((query) =>
        [
          ...TRANSACTION_PRICE_FIELDS,
          ...PRICE_COLUMNS.map((column) => `"${column}"`),
          'IDX_TRANSACTION_SALE_ADDRESS_BUY_PRICE_AE',
        ].some((name) => query.includes(name)),
      );
    expect(touched).toEqual([]);
  });

  it('serves the token-performance price probes from the new index', async () => {
    const plan: Array<{ 'QUERY PLAN': string }> = await ds.transaction(
      async (manager) => {
        await manager.query('SET LOCAL enable_seqscan = off');
        await manager.query('SET LOCAL enable_bitmapscan = off');
        return manager.query(
          `EXPLAIN ${REFRESH_ALL_TOKEN_PERFORMANCE_SQL.upsert}`,
        );
      },
    );
    expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain(
      'IDX_TRANSACTION_SALE_ADDRESS_BUY_PRICE_AE',
    );
  });

  it('gives the previous release its json and trigger back on a revert', async () => {
    const trades = [
      ['th_new', '7.5', TEST_RATES],
      ['th_new_unpriced', 'NaN', SNAPSHOT_RATES],
      ['th_new_no_rates', '7.5', null],
    ] as const;
    for (const [hash, ae, rates] of trades) {
      await storeTrade(hash, samePrice(ae), rates);
    }
    const numbers = () =>
      ds.query(
        `SELECT tx_hash, ${TRANSACTION_PRICE_FIELDS.join(', ')} FROM transactions ORDER BY tx_hash`,
      );
    const before = await numbers();

    const migration = new TransactionPriceJsonOptional1798012800000();
    await migration.down(runner);
    try {
      for (const [hash, ae, rates] of trades) {
        for (const json of Object.values(await storedJson(hash))) {
          expect(json).toBe(priceJson(ae, rates));
        }
      }
      expect(await numbers()).toEqual(before);
      await expect(
        storeTrade('th_after_revert', samePrice('1'), TEST_RATES),
      ).rejects.toMatchObject({ code: '23502' });

      await storeLegacy(ds, { hash: 'th_previous_release', prices: trade });
      const entity = await repository.findOneByOrFail({
        tx_hash: 'th_previous_release',
      });
      for (const column of PRICE_COLUMNS) {
        expect(JSON.stringify(entity[column])).toBe(trade[column]);
      }
    } finally {
      await migration.up(runner);
    }
  });
});
