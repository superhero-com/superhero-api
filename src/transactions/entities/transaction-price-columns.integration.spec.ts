import 'dotenv/config';
import BigNumber from 'bignumber.js';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource, QueryRunner, Repository } from 'typeorm';
import { TransactionPriceColumns1718900000048 } from '@/migrations/1718900000048-TransactionPriceColumns';
import { REFRESH_ALL_TOKEN_PERFORMANCE_SQL } from '@/tokens/utils/token-performance-sql.util';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { priceJson, TEST_RATES } from '@/test/harness/transaction-prices';
import {
  PRICE_COLUMNS,
  priceJsonSql,
  toTransactionResponseRow,
  TRANSACTION_PRICE_FIELDS,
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

async function insertLegacy(ds: DataSource, row: LegacyRow): Promise<void> {
  const price = (column: (typeof PRICE_COLUMNS)[number]) =>
    row.prices[column] === undefined ? priceJson('1') : row.prices[column];
  await ds.query(
    `INSERT INTO transactions
       (tx_hash, sale_address, tx_type, block_height, address, volume,
        amount, unit_price, previous_buy_price, buy_price, market_cap, created_at)
     VALUES ($1, 'ct_sale', $2, 1, 'ak_trader', $3, $4, $5, $6, $7, $8, $9)`,
    [
      row.hash,
      row.type ?? 'buy',
      row.volume ?? '1',
      ...PRICE_COLUMNS.map(price),
      row.createdAt ?? '2026-12-01T00:00:00Z',
    ],
  );
}

d('transactions price columns (migration 1718900000048)', () => {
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
      await insertLegacy(ds, row);
    }
    await new TransactionPriceColumns1718900000048().up(runner);
    repository = ds.getRepository(Transaction);
  }, 120_000);

  afterAll(async () => {
    await runner?.release();
    if (db) await db.drop();
  }, 60_000);

  const storedJson = async (hash: string) =>
    (
      await ds.query(
        `SELECT ${PRICE_COLUMNS.map((c) => `${c}::text AS ${c}`).join(', ')} FROM transactions WHERE tx_hash = $1`,
        [hash],
      )
    )[0] as Record<string, string | null>;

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

  it('fills the columns on insert and recomputes them on an upsert', async () => {
    const base = {
      tx_hash: 'th_live',
      sale_address: 'ct_sale',
      tx_type: 'buy',
      block_height: 2,
      address: 'ak_trader',
      volume: new BigNumber(1),
      protocol_reward: new BigNumber(0),
      total_supply: new BigNumber(1),
      created_at: new Date(),
    };
    const prices = (rates: Record<string, number>) =>
      Object.fromEntries(
        PRICE_COLUMNS.map((c) => [c, JSON.parse(priceJson('7.5', rates))]),
      );

    await repository.upsert({ ...base, ...prices(TEST_RATES) } as any, {
      conflictPaths: ['tx_hash'],
    });
    let entity = await repository.findOneByOrFail({ tx_hash: 'th_live' });
    expect(entity.rate_usd).toBe(String(TEST_RATES.usd));
    expect(entity.buy_price).toEqual(JSON.parse(priceJson('7.5')));

    // A re-processed trade is priced at the rates of the second pass.
    await repository.upsert({ ...base, ...prices(SNAPSHOT_RATES) } as any, {
      conflictPaths: ['tx_hash'],
    });
    entity = await repository.findOneByOrFail({ tx_hash: 'th_live' });
    expect(entity.rate_usd).toBe(String(SNAPSHOT_RATES.usd));
    expect(entity.buy_price).toEqual(
      JSON.parse(priceJson('7.5', SNAPSHOT_RATES)),
    );

    // Re-priced as 0 / NaN only: the rates come from the nearest snapshot,
    // not from the row's earlier values.
    const unpriced = Object.fromEntries(
      PRICE_COLUMNS.map((c) => [
        c,
        JSON.parse(priceJson(c === 'amount' ? '0' : 'NaN')),
      ]),
    );
    await repository.upsert({ ...base, ...unpriced } as any, {
      conflictPaths: ['tx_hash'],
    });
    entity = await repository.findOneByOrFail({ tx_hash: 'th_live' });
    expect(entity.rate_usd).toBe(String(TEST_RATES.usd));
    expect(entity.amount_ae).toBe('0');
  });

  it('check script reports only the objects that cannot be rebuilt', async () => {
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
    const notSame = rows
      .filter((row) => row.outcome !== 'same')
      .map((row) => [row.column_name, row.outcome, row.examples]);
    expect(notSame).toEqual([['buy_price', 'differs', ['th_mixed_rates']]]);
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
});
