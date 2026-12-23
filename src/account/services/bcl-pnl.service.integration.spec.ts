import 'dotenv/config';
import { DataSource, QueryRunner } from 'typeorm';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { installTransactionPriceColumns } from '@/test/harness/transaction-prices';
import { Transaction } from '@/transactions/entities/transaction.entity';
import { BclPnlService, TokenPnlResult } from './bcl-pnl.service';

const HAS_DB = !!process.env.DB_HOST;
const d = HAS_DB ? describe : describe.skip;

const ME = 'ak_me';
const OTHER = 'ak_other';
const BLOCK_MS = 180_000;
const START = Date.UTC(2025, 0, 1);
/** The first block of a day. */
const day = (days: number) => days * 480;
const timeOf = (block: number) => START + block * BLOCK_MS;

type Price = Record<string, string | null>;
interface Trade {
  sale: string;
  type: 'buy' | 'sell' | 'create_community';
  block: number;
  address: string;
  volume: string;
  amount: Price;
  buyPrice: Price;
  // Trades in one micro block share created_at (it is the micro block time).
  microBlock: number;
}

const trade = (
  sale: string,
  type: Trade['type'],
  block: number,
  address: string,
  volume: string,
  amount: Price,
  buyPrice: Price,
  microBlock = 0,
): Trade => ({
  sale,
  type,
  block,
  address,
  volume,
  amount,
  buyPrice,
  microBlock,
});

const p = (ae: string | null, usd: string | null): Price => ({ ae, usd });

async function insertTrades(ds: DataSource, trades: Trade[]) {
  for (const t of trades) {
    await ds.query(
      `INSERT INTO transactions
         (tx_hash, sale_address, tx_type, block_height, address, volume,
          amount, unit_price, buy_price, created_at)
       VALUES ('th_' || (SELECT count(*) FROM transactions),
               $1, $2, $3, $4, $5, $6, '{}', $7, $8)`,
      [
        t.sale,
        t.type,
        t.block,
        t.address,
        t.volume,
        JSON.stringify(t.amount),
        JSON.stringify(t.buyPrice),
        new Date(timeOf(t.block) + t.microBlock * 3_000),
      ],
    );
  }
}

const handPicked: Trade[] = [
  trade('ct_ties', 'buy', 100, ME, '10', p('10', '20'), p('1', '2')),
  trade('ct_ties', 'buy', 110, OTHER, '1', p('1', '2'), p('1.1', '2.2')),
  // Three trades in one micro block, each with a different price.
  trade('ct_ties', 'buy', 130, OTHER, '1', p('1', '2'), p('1.31', '2.62')),
  trade('ct_ties', 'buy', 130, OTHER, '1', p('1', '2'), p('1.32', '2.64')),
  trade('ct_ties', 'sell', 130, OTHER, '1', p('1', '2'), p('1.3', '2.6')),
  trade('ct_ties', 'sell', 140, ME, '4', p('6', '12'), p('NaN', '2.8')),
  // No USD rate: the AE price lookup takes this trade, the USD one skips it.
  trade('ct_ties', 'buy', 150, OTHER, '1', p('1', 'NaN'), p('1.5', 'NaN')),
  trade('ct_ties', 'buy', 160, OTHER, '1', p('1', '2'), {}),
  trade('ct_ties', 'buy', 165, OTHER, '1', p('1', '2'), p('null', '')),
  trade('ct_ties', 'buy', 170, OTHER, '1', p('1', '2'), p(null, null)),
  trade('ct_closed', 'buy', 105, ME, '5', p('5', '10'), p('1', '2')),
  trade('ct_closed', 'sell', 145, ME, '5', p('7', '14'), p('1.4', '2.8')),
  trade('ct_no_price', 'buy', 120, ME, '3', p('3', 'NaN'), p('NaN', 'NaN')),
  trade('ct_block', 'create_community', 90, ME, '2', p('2', '4'), p('1', '2')),
  trade('ct_block', 'buy', 125, ME, '1', p('1.2', '2.4'), p('1.2', '2.4'), 1),
  trade('ct_block', 'buy', 125, ME, '1', p('1.3', '2.6'), p('1.3', '2.6'), 2),
  trade('ct_foreign', 'buy', 115, OTHER, '1', p('1', '2'), p('1', '2')),
];

// Deterministic bulk trades with frequent same-micro-block ties.
function generatedTrades(): Trade[] {
  let seed = 7;
  const random = () =>
    (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];
  const number = (max: number) => (random() * max).toFixed(6);
  const price = (): Price => {
    const r = random();
    if (r < 0.06) return { ae: 'NaN', usd: 'NaN' };
    if (r < 0.1) return { ae: number(5), usd: 'NaN' };
    if (r < 0.14) return { ae: 'NaN', usd: number(9) };
    if (r < 0.17) return {};
    return { ae: number(5), usd: number(9) };
  };
  return Array.from({ length: 400 }, () =>
    trade(
      pick(['ct_g0', 'ct_g1', 'ct_g2', 'ct_g3', 'ct_g4']),
      pick(['buy', 'buy', 'sell', 'create_community'] as const),
      100 + Math.floor(random() * 300),
      pick([ME, ME, 'ak_other', 'ak_other2']),
      number(100),
      random() < 0.05
        ? { ae: 'NaN', usd: number(90) }
        : { ae: number(50), usd: number(90) },
      price(),
      Math.floor(random() * 3),
    ),
  );
}

const TOTAL_KEYS = [
  'totalCostBasisAe',
  'totalCostBasisUsd',
  'totalCurrentValueAe',
  'totalCurrentValueUsd',
  'totalGainAe',
  'totalGainUsd',
] as const;

// Totals are summed in a different token order, so only the last bits may
// differ; per-token values must match exactly.
function expectSameResult(actual: TokenPnlResult, expected: TokenPnlResult) {
  expect(actual.pnls).toEqual(expected.pnls);
  for (const key of TOTAL_KEYS) {
    expect(actual[key]).toBeCloseTo(expected[key], 6);
  }
}

// calculateTokenPnls answers one account and height per query, so it is what
// the batches are checked against.
d('BclPnlService batches (integration)', () => {
  let db: IsolatedDb;
  let runner: QueryRunner;
  let service: BclPnlService;

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Transaction],
      migrations: [],
    });
    await db.dataSource.synchronize();
    await installTransactionPriceColumns(db.dataSource);

    await insertTrades(db.dataSource, [...handPicked, ...generatedTrades()]);
    await db.dataSource.query('ANALYZE transactions');

    // Tied trades come back in index order, so both sides must use the index
    // scans prod runs; a table this small would otherwise get seq scans.
    runner = db.dataSource.createQueryRunner();
    await runner.connect();
    await runner.query('SET enable_seqscan = off');
    await runner.query('SET enable_bitmapscan = off');
    service = new BclPnlService(runner.manager.getRepository(Transaction));
  }, 60_000);

  afterAll(async () => {
    await runner?.release();
    if (db) await db.drop();
  }, 60_000);

  const heightSets: Record<string, number[]> = {
    'every 10 blocks': Array.from({ length: 34 }, (_, i) => 90 + i * 10),
    'trade blocks and the ones after': [100, 101, 125, 126, 130, 131, 145, 146],
    'unsorted with duplicates': [300, 125, 300, 101, 260],
    'height 0 and below the first trade': [0, 50, 95, 200],
    'one height above every trade': [401],
    'two heights far apart': [1, 1000],
  };

  for (const address of [ME, OTHER, 'ak_nobody']) {
    for (const [label, heights] of Object.entries(heightSets)) {
      it(`matches calculateTokenPnls for ${address}: ${label}`, async () => {
        const batch = await service.calculateTokenPnlsBatch(address, heights);
        const totalsOnly = await service.calculateTokenPnlsBatch(
          address,
          heights,
          false,
        );

        const uniqueHeights = [...new Set(heights)];
        expect([...batch.keys()]).toEqual(uniqueHeights);
        for (const height of uniqueHeights) {
          const expected = await service.calculateTokenPnls(address, height);
          expectSameResult(batch.get(height)!, expected);
          expect(totalsOnly.get(height)).toEqual({
            ...batch.get(height)!,
            pnls: {},
          });
        }
      });
    }
  }

  it.each([undefined, 130])(
    'matches calculateTokenPnls for many accounts at once, from block %s',
    async (from) => {
      const heights = [401, 100, 130, 131, 130, 250];
      const addresses = [ME, OTHER, 'ak_nobody', ME];

      const batch = await service.calculateTokenPnlsBatchForAddresses(
        addresses,
        heights,
        from,
      );

      expect([...batch.keys()]).toEqual([ME, OTHER, 'ak_nobody']);
      for (const [address, byHeight] of batch) {
        expect([...byHeight.keys()]).toEqual([401, 100, 130, 131, 250]);
        for (const [height, result] of byHeight) {
          expectSameResult(
            result,
            await service.calculateTokenPnls(address, height, from),
          );
        }
      }
    },
  );

  it('have no results without accounts, heights or days', async () => {
    const none = new Map();

    expect(await service.calculateTokenPnlsBatch(ME, [])).toEqual(none);
    expect(
      await service.calculateTokenPnlsBatchForAddresses([], [100]),
    ).toEqual(none);
    expect(await service.calculateTokenPnlsBatchForAddresses([ME], [])).toEqual(
      none,
    );
    expect(await service.calculateDailyPnlBatch(ME, [])).toEqual(none);
  });

  it('prices a micro-block tie the way the single-height lookup does', async () => {
    const batch = await service.calculateTokenPnlsBatch(ME, [100, 131]);
    const expected = await service.calculateTokenPnls(ME, 131);

    expect(batch.get(131)!.pnls.ct_ties.current_unit_price).toEqual(
      expected.pnls.ct_ties.current_unit_price,
    );
  });

  it('values ct_closed from its trades: bought 5 for 5 AE, sold at 145 for 7 AE', async () => {
    const batch = await service.calculateTokenPnlsBatch(ME, [145, 146]);

    // 145: the sell is not counted yet, but its 1.4 price already applies.
    expect(batch.get(145)!.pnls.ct_closed).toEqual({
      current_unit_price: { ae: 1.4, usd: 2.8 },
      percentage: 40,
      invested: { ae: 5, usd: 10 },
      current_value: { ae: 7, usd: 14 },
      gain: { ae: 2, usd: 4 },
    });
    expect(batch.get(146)!.pnls.ct_closed).toEqual({
      current_unit_price: { ae: 1.4, usd: 2.8 },
      percentage: 40,
      invested: { ae: 5, usd: 10 },
      current_value: { ae: 0, usd: 0 },
      gain: { ae: 2, usd: 4 },
    });
  });
});

// Worked out by hand. Each case has an account and tokens of its own.
d('BclPnlService worked examples (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let service: BclPnlService;

  /** An AE amount and its value at that many USD per AE. */
  const at = (ae: number, rate: number) => p(String(ae), String(ae * rate));
  const pnl = (
    price: [number, number],
    invested: [number, number],
    value: [number, number],
    gain: [number, number],
  ) => {
    const amount = ([ae, usd]: [number, number]) => ({ ae, usd });
    return {
      current_unit_price: amount(price),
      percentage: invested[0] ? (gain[0] / invested[0]) * 100 : 0,
      invested: amount(invested),
      current_value: amount(value),
      gain: amount(gain),
    };
  };

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Transaction],
      migrations: [],
    });
    ds = db.dataSource;
    await ds.synchronize();
    await installTransactionPriceColumns(ds);
    service = new BclPnlService(ds.getRepository(Transaction));
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  it('counts everything spent, received and still held', async () => {
    await insertTrades(ds, [
      trade(
        'ct_all',
        'create_community',
        10,
        'ak_all',
        '10',
        at(10, 2),
        at(1, 2),
      ),
      trade('ct_all', 'buy', 20, 'ak_all', '10', at(30, 2), at(3, 2)),
      trade('ct_all', 'sell', 30, 'ak_all', '5', at(20, 3), at(4, 3)),
      // In the block asked for: its price counts, the trade does not.
      trade('ct_all', 'sell', 40, 'ak_all', '1', at(5, 4), at(5, 4)),
      trade('ct_all', 'buy', 41, 'ak_other', '1', at(9, 9), at(9, 9)),
    ]);

    const result = await service.calculateTokenPnls('ak_all', 40);

    expect(result).toEqual({
      // Spent 40 AE ($80), got 20 AE ($60) back and holds 15 at 5 AE ($20).
      pnls: { ct_all: pnl([5, 20], [40, 80], [75, 300], [55, 280]) },
      totalCostBasisAe: 40,
      totalCostBasisUsd: 80,
      totalCurrentValueAe: 75,
      totalCurrentValueUsd: 300,
      totalGainAe: 55,
      totalGainUsd: 280,
    });
  });

  it('sums the tokens of an account', async () => {
    await insertTrades(ds, [
      trade('ct_sum1', 'buy', 10, 'ak_sum', '1', at(1, 2), at(3, 2)),
      trade('ct_sum2', 'buy', 10, 'ak_sum', '2', at(8, 2), at(1, 2)),
    ]);

    expect(await service.calculateTokenPnls('ak_sum', 11)).toMatchObject({
      totalCostBasisAe: 9,
      totalCostBasisUsd: 18,
      totalCurrentValueAe: 5,
      totalCurrentValueUsd: 10,
      totalGainAe: -4,
      totalGainUsd: -8,
    });
  });

  it('gives a range of blocks only the gains of its sells, at the average cost', async () => {
    await insertTrades(ds, [
      // 20 tokens for 40 AE ($100): 2 AE ($5) each.
      trade('ct_range', 'buy', 100, 'ak_range', '10', at(10, 1), at(1, 1)),
      trade('ct_range', 'buy', 200, 'ak_range', '10', at(30, 3), at(3, 3)),
      trade('ct_range', 'sell', 300, 'ak_range', '5', at(15, 3), at(3, 4)),
      trade('ct_range', 'sell', 400, 'ak_range', '5', at(5, 2), at(1, 2)),
    ]);
    const inRange = async (from: number, to: number) =>
      (await service.calculateTokenPnls('ak_range', to, from)).pnls.ct_range;

    expect(await inRange(300, 400)).toEqual(
      pnl([1, 2], [10, 25], [15, 30], [5, 20]),
    );
    expect(await inRange(301, 401)).toEqual(
      pnl([1, 2], [10, 25], [10, 20], [-5, -15]),
    );
    expect(await inRange(401, 500)).toEqual(
      pnl([1, 2], [0, 0], [10, 20], [0, 0]),
    );
  });

  it('gives each day the gains of its sells, midnight belonging to the day it starts', async () => {
    await insertTrades(ds, [
      trade('ct_day', 'buy', 10, 'ak_day', '10', at(10, 2), at(1, 2)),
      trade('ct_day', 'sell', day(1), 'ak_day', '2', at(4, 2), at(2, 2)),
      trade('ct_day', 'sell', day(1) + 100, 'ak_day', '1', at(3, 4), at(3, 4)),
      trade('ct_day', 'sell', day(1) + 99, 'ak_other', '1', at(9, 2), at(3, 4)),
      trade('ct_day', 'sell', day(2), 'ak_day', '1', at(6, 2), at(6, 2)),
    ]);
    const window = (n: number) => ({
      dayStartTs: timeOf(day(n)),
      snapshotTs: timeOf(day(n + 1)),
    });

    const days = await service.calculateDailyPnlBatch('ak_day', [
      window(1),
      window(0),
      window(2),
      window(-1),
    ]);

    expect([...days].map(([end, { pnls }]) => [end, pnls.ct_day])).toEqual([
      [window(1).snapshotTs, pnl([3, 12], [3, 6], [21, 84], [4, 14])],
      [window(0).snapshotTs, pnl([1, 2], [0, 0], [10, 20], [0, 0])],
      [window(2).snapshotTs, pnl([6, 12], [1, 2], [36, 72], [5, 10])],
      [window(-1).snapshotTs, undefined],
    ]);
  });

  it('reads trades and prices as of one moment when asked to', async () => {
    await insertTrades(ds, [
      trade('ct_now', 'buy', 10, 'ak_now', '10', at(10, 2), at(1, 2)),
    ]);
    // Someone else's trade lands after the first of the two reads.
    const transaction = ds.manager.transaction.bind(ds.manager);
    const spy = jest.spyOn(ds.manager, 'transaction').mockImplementation(((
      isolation: any,
      work: any,
    ) =>
      transaction(isolation, async (manager) => {
        const query = manager.query.bind(manager);
        jest
          .spyOn(manager, 'query')
          .mockImplementationOnce(async (sql, params) => {
            const rows = await query(sql, params);
            await insertTrades(ds, [
              trade('ct_now', 'buy', 11, 'ak_other', '1', at(7, 2), at(7, 2)),
            ]);
            return rows;
          });
        return work(manager);
      })) as any);

    const before = await service.calculateTokenPnlsBatch(
      'ak_now',
      [20],
      true,
      true,
    );
    spy.mockRestore();
    const after = await service.calculateTokenPnlsBatch(
      'ak_now',
      [20],
      true,
      true,
    );

    expect(before.get(20)!.totalCurrentValueAe).toBe(10);
    expect(after.get(20)!.totalCurrentValueAe).toBe(70);
  });

  describe('trading stats', () => {
    const stats = (address: string, from: number, to: number) =>
      service.calculateTradingStats(
        address,
        new Date(timeOf(day(from))),
        new Date(timeOf(day(to))),
      );

    it('judge the sells of the days asked for by the average cost', async () => {
      await insertTrades(ds, [
        // 20 tokens for 40 AE ($50): 2 AE ($2.5) each.
        trade('ct_st', 'buy', day(0), 'ak_st', '10', at(10, 2), at(1, 2)),
        trade('ct_st', 'buy', day(1), 'ak_st', '10', at(30, 1), at(3, 1)),
        trade('ct_st', 'sell', day(2), 'ak_st', '1', at(90, 1), at(1, 1)),
        trade('ct_st', 'sell', day(3), 'ak_st', '5', at(20, 1), at(4, 1)),
        // Breaks even in AE, though at that day's rate it is the best in USD.
        trade('ct_st', 'sell', day(4), 'ak_st', '2', at(4, 10), at(2, 10)),
        trade('ct_st', 'sell', day(5), 'ak_st', '2', at(5, 1), at(1, 1)),
        trade('ct_st', 'sell', day(5), 'ak_st', '1', at(1, 1), at(1, 1)),
        trade('ct_st', 'sell', day(6), 'ak_st', '1', at(80, 1), at(1, 1)),
      ]);

      const result = await stats('ak_st', 3, 6);

      expect(result).toMatchObject({
        topWin: { ae: 10, usd: 7.5 },
        winRate: 50,
        totalTrades: 4,
        winningTrades: 2,
      });
      // Held since the first buy: 3, 4, 5 and 5 days.
      expect(result.avgDurationSeconds).toBe(4.25 * 86_400);
    });

    it('value what is still held at the latest price anyone paid', async () => {
      await insertTrades(ds, [
        trade('ct_held', 'buy', day(0), 'ak_held', '10', at(20, 2), at(2, 2)),
        trade('ct_held', 'sell', day(1), 'ak_held', '4', at(8, 2), at(1, 2)),
        trade('ct_held', 'buy', day(2), 'ak_other', '1', at(3, 5), at(3, 5)),
        trade(
          'ct_held',
          'buy',
          day(3),
          'ak_other',
          '1',
          at(1, 1),
          p('NaN', 'NaN'),
        ),
        trade('ct_gone', 'buy', day(0), 'ak_held', '1', at(5, 2), at(5, 2)),
        trade('ct_gone', 'sell', day(1), 'ak_held', '1', at(1, 2), at(1, 2)),
      ]);

      // 6 left at 3 AE ($15) that cost 2 AE ($4) each.
      expect((await stats('ak_held', 8, 9)).unrealizedProfit).toEqual({
        ae: 6,
        usd: 66,
      });
    });

    it('are zero for an account that never traded', async () => {
      expect(await stats('ak_nobody', 0, 9)).toEqual({
        topWin: { ae: 0, usd: 0 },
        unrealizedProfit: { ae: 0, usd: 0 },
        winRate: 0,
        avgDurationSeconds: 0,
        totalTrades: 0,
        winningTrades: 0,
      });
    });
  });
});
