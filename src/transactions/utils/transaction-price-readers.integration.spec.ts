import 'dotenv/config';
import { DataSource } from 'typeorm';
import { AccountService } from '@/account/services/account.service';
import { BclPnlService } from '@/account/services/bcl-pnl.service';
import { LeaderboardService } from '@/account/services/leaderboard.service';
import { CacheDailyAnalyticsDataService } from '@/analytics/services/cache-daily-analytics-data.service';
import { ChallengeAnalyticsService } from '@/analytics/services/challenge-analytics.service';
import { Token } from '@/tokens/entities/token.entity';
import { TokensService } from '@/tokens/tokens.service';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { priceJson, TEST_RATES } from '@/test/harness/transaction-prices';
import { AnalyticsTransactionsController } from '../controllers/analytics-transactions.controller';
import { Transaction } from '../entities/transaction.entity';
import { TransactionHistoryService } from '../services/transaction-history.service';

const d = process.env.DB_HOST ? describe : describe.skip;

/**
 * Runs every raw query that reads the price columns through EXPLAIN on the
 * migrated schema: most of these paths have only mocked unit tests, which
 * can't see a column the SQL names but the table lacks.
 */
d('raw queries over the transactions price columns', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  const explained: string[] = [];
  const failed: Array<{ sql: string; error: string }> = [];
  // A call that fails before its query, e.g. on a dependency this harness
  // doesn't provide, would otherwise drop out of the check unnoticed.
  const reached: Array<{ call: string; readers: number }> = [];

  const explain = async (sql: string, params: unknown[] = []) => {
    try {
      await ds.query(`EXPLAIN ${sql}`, params);
      explained.push(sql);
    } catch (error) {
      failed.push({ sql, error: (error as Error).message });
      throw error;
    }
    return [];
  };
  // A repository whose raw queries are explained; query builders stay real.
  const explaining = <T extends object>(real: T): T =>
    new Proxy(real, {
      get: (target, key) =>
        key === 'query'
          ? explain
          : key === 'count'
            ? async () => 0
            : (target as any)[key],
    });
  const quiet = { log() {}, warn() {}, error() {}, debug() {} };
  const build = <T extends object>(type: { prototype: T }, fields: object): T =>
    Object.assign(Object.create(type.prototype), { logger: quiet }, fields);
  const settle = async (call: string, work: () => Promise<unknown>) => {
    const before = explained.length;
    await work().catch(() => undefined);
    const readers = explained
      .slice(before)
      .filter((sql) => /_ae\b|rate_usd/.test(sql)).length;
    reached.push({ call, readers });
  };

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Transaction],
      migrations: [__dirname + '/../../migrations/*.ts'],
    });
    ds = db.dataSource;
    await ds.runMigrations();

    const transactions = explaining(ds.getRepository(Transaction));
    const sqlOnly = explaining({});
    const token = {
      sale_address: 'ct_sale',
      address: 'ct_token',
      symbol: 'TKN',
      created_at: new Date(),
    } as Token;
    const start = new Date('2026-01-01T00:00:00Z');
    const end = new Date('2026-01-08T00:00:00Z');

    const pnl = new BclPnlService(transactions);
    await settle('calculateTokenPnls', () =>
      pnl.calculateTokenPnls('ak_me', 200),
    );
    await settle('calculateTokenPnls from a height', () =>
      pnl.calculateTokenPnls('ak_me', 200, 100),
    );
    await settle('calculateTokenPnlsBatch', () =>
      pnl.calculateTokenPnlsBatch('ak_me', [100, 200]),
    );
    await settle('calculateTokenPnlsBatchForAddresses', () =>
      pnl.calculateTokenPnlsBatchForAddresses(['ak_me'], [100]),
    );
    await settle('calculateDailyPnlBatch', () =>
      pnl.calculateDailyPnlBatch('ak_me', [
        { dayStartTs: start.getTime(), snapshotTs: end.getTime() },
      ]),
    );
    await settle('calculateTradingStats', () =>
      pnl.calculateTradingStats('ak_me', start, end),
    );

    const leaderboard = build(LeaderboardService, {
      transactionsRepository: transactions,
    });
    await settle('queryActiveAddressRows', () =>
      (leaderboard as any).queryActiveAddressRows({ start, end }, 10),
    );

    const accounts = build(AccountService, {
      transactionRepository: transactions,
      accountRepository: sqlOnly,
      isPullingAccounts: false,
    });
    await settle('aggregateAccountRow', () =>
      (accounts as any).aggregateAccountRow('ak_me', transactions),
    );
    await settle('saveAllActiveAccounts', () =>
      accounts.saveAllActiveAccounts(),
    );

    const analytics = build(CacheDailyAnalyticsDataService, {
      transactionsRepository: transactions,
      tokensRepository: sqlOnly,
      analyticsRepository: sqlOnly,
    });
    await settle('getDateAnalytics', () =>
      analytics.getDateAnalytics(start, end),
    );
    await settle('getDateAnalytics for an address', () =>
      analytics.getDateAnalytics(start, end, 'ak_me'),
    );
    await settle('getDateRangeAnalyticsLive', () =>
      analytics.getDateRangeAnalyticsLive(start, end, 'ak_me'),
    );

    const challenge = build(ChallengeAnalyticsService, {
      transactionRepository: transactions,
    });
    await settle('fetchTransactionsPerDay', () =>
      (challenge as any).fetchTransactionsPerDay(['ak_me'], start, end),
    );

    const controller = build(AnalyticsTransactionsController, {
      transactionsRepository: transactions,
    });
    await settle('getMarketCapSum', () =>
      (controller as any).getMarketCapSum('2026-01-01'),
    );

    const tokens = build(TokensService, {
      transactionsRepository: transactions,
      postsRepository: sqlOnly,
    });
    await settle('calculateTokenTrendingMetrics', () =>
      tokens.calculateTokenTrendingMetrics(token),
    );

    const history = build(TransactionHistoryService, {
      transactionsRepository: transactions,
      dataSource: sqlOnly,
    });
    for (const interval of ['1d', '30d', 'all-time'] as const) {
      await settle(`getForPreview ${interval}`, () =>
        history.getForPreview(token, interval),
      );
    }
    await settle('getPaginatedHistoricalData', () =>
      history.getPaginatedHistoricalData({
        token,
        interval: 3600,
        convertTo: 'eur',
        page: 1,
        limit: 10,
      } as any),
    );
  }, 120_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  it('all of them plan against the migrated schema', () => {
    expect(failed).toEqual([]);
  });

  it('reached a query on the new columns from every call', () => {
    expect(reached.filter(({ readers }) => readers === 0)).toEqual([]);
  });

  // The checks above only plan each query. These run one reader of each SQL
  // shape over trades written as json, and expect what the json readers gave.
  describe('on stored trades', () => {
    const insertTrade = (
      hash: string,
      saleAddress: string,
      type: 'buy' | 'sell',
      amountAe: string,
      marketCapAe: string,
      rates: Record<string, number> | null,
      createdAt: string,
    ) =>
      ds.query(
        `INSERT INTO transactions
           (tx_hash, sale_address, tx_type, block_height, address, volume,
            amount, unit_price, previous_buy_price, buy_price, market_cap, created_at)
         VALUES ($1, $2, $3, 1, 'ak_vol', 1, $4, $5, $5, $5, $6, $7)`,
        [
          hash,
          saleAddress,
          type,
          priceJson(amountAe, rates),
          priceJson('1', rates),
          priceJson(marketCapAe, rates),
          createdAt,
        ],
      );
    const repository = () => ds.getRepository(Transaction);

    beforeAll(async () => {
      // A complete snapshot a missing rate could wrongly be taken from.
      await ds.query(
        `INSERT INTO coin_prices (rates, created_at) VALUES ($1, '2026-01-02T00:00:00Z')`,
        [JSON.stringify(TEST_RATES)],
      );
      const at = (hour: number) => `2026-01-02T0${hour}:00:00Z`;
      await insertTrade('th_v1', 'ct_a', 'buy', '10', '50', TEST_RATES, at(1));
      await insertTrade(
        'th_v2',
        'ct_a',
        'sell',
        '2.5',
        '100',
        TEST_RATES,
        at(2),
      );
      await insertTrade('th_v3', 'ct_b', 'buy', 'NaN', '50', TEST_RATES, at(3));
      await insertTrade('th_v4', 'ct_b', 'buy', '4', '70', null, at(4));
      // Priced from a snapshot without currencies: every fiat is "NaN".
      await insertTrade('th_v5', 'ct_b', 'sell', '3', 'NaN', {}, at(5));
    });

    it('sums USD volume over the trades that have a USD price', async () => {
      const leaderboard = build(LeaderboardService, {
        transactionsRepository: repository(),
      });
      const rows = await (leaderboard as any).queryActiveAddressRows(
        {
          start: new Date('2026-01-01T00:00:00Z'),
          end: new Date('2026-01-08T00:00:00Z'),
        },
        10,
      );
      expect(rows).toEqual([
        {
          address: 'ak_vol',
          buy_count: 3,
          sell_count: 2,
          volume_usd: expect.any(String),
        },
      ]);
      // (10 + 2.5) AE x 0.00344456.
      expect(Number(rows[0].volume_usd)).toBe(0.043057);
    });

    it('sums AE volume over the trades whose amount is a number', async () => {
      const accounts = build(AccountService, {});
      const account = await (accounts as any).aggregateAccountRow(
        'ak_vol',
        repository(),
      );
      expect(account.total_volume.toFixed()).toBe('19.5');
    });

    it('returns daily AE volume as the same text', async () => {
      const controller = build(AnalyticsTransactionsController, {
        transactionsRepository: repository(),
      });
      await expect(
        controller.dailyTradeVolume({
          start_date: '2026-01-01',
          end_date: '2026-01-05',
          account_address: 'ak_vol',
        } as any),
      ).resolves.toEqual([
        { date: expect.any(Date), volume_ae: '19.5', transaction_count: '5' },
      ]);
    });

    it('counts a token whose latest market cap is NaN as nothing', async () => {
      const controller = build(AnalyticsTransactionsController, {
        transactionsRepository: repository(),
      });
      // ct_b's latest is NaN, so its earlier 70 doesn't count.
      await expect(
        (controller as any).getMarketCapSum('2026-01-05'),
      ).resolves.toEqual({ date: '2026-01-05', sum: 100 });
    });

    describe('with a trade that has no market cap', () => {
      beforeAll(async () => {
        await ds.query(
          `UPDATE transactions SET market_cap_ae = NULL WHERE tx_hash = 'th_v4'`,
        );
      });

      it.each([
        ['before the first trade', '2026-01-02T00:59:59Z', '0'],
        ['at the first trade', '2026-01-02T01:00:00Z', '50'],
        ['with both tokens priced', '2026-01-02T03:30:00Z', '150'],
        // ct_b keeps its earlier 50.
        ['after the trade without one', '2026-01-02T04:30:00Z', '150'],
        ['after a NaN market cap', '2026-01-03T00:00:00Z', '100'],
      ])(
        'sums the latest market cap of every token %s',
        async (_, until, sum) => {
          const analytics = build(CacheDailyAnalyticsDataService, {
            transactionsRepository: repository(),
          });
          const total = await (analytics as any).getMarketCapSum(until);
          expect(total.toString()).toBe(sum);
        },
      );
    });
  });
});
