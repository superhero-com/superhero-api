import 'dotenv/config';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import request from 'supertest';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { installTransactionPriceColumns } from '@/test/harness/transaction-prices';
import { Token } from '@/tokens/entities/token.entity';
import { TokensService } from '@/tokens/tokens.service';
import { Transaction } from '../entities/transaction.entity';
import { TransactionHistoryService } from '../services/transaction-history.service';
import { HistoricalController } from './historical.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 0, 1);

d('Token price history API (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;
  let trades = 0;

  const get = async (path: string) =>
    (await request(app.getHttpServer()).get(`/tokens${path}`).expect(200)).body;

  const trade = (at: number, ae: string, usd: string | null = ae) =>
    db.dataSource.getRepository(Transaction).insert({
      tx_hash: `th_${++trades}`,
      sale_address: 'ct_sale',
      tx_type: 'buy',
      block_height: 1,
      address: 'ak_buyer',
      volume: new BigNumber(5),
      total_supply: new BigNumber(1000),
      amount: {} as any,
      unit_price: {} as any,
      buy_price: { ae, usd } as any,
      market_cap: { ae: `${ae}00`, usd: usd && `${usd}00` } as any,
      created_at: new Date(at),
    });

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Transaction, Token],
      migrations: [],
    });
    const { dataSource } = db;
    await dataSource.synchronize();
    await installTransactionPriceColumns(dataSource);

    const module = await Test.createTestingModule({
      controllers: [HistoricalController],
      providers: [
        TransactionHistoryService,
        {
          provide: getRepositoryToken(Transaction),
          useValue: dataSource.getRepository(Transaction),
        },
        {
          provide: getRepositoryToken(Token),
          useValue: dataSource.getRepository(Token),
        },
        { provide: getDataSourceToken(), useValue: dataSource },
        {
          provide: TokensService,
          useValue: {
            lookupToken: (name: string) =>
              dataSource.getRepository(Token).findOneBy({ name }),
          },
        },
        {
          provide: CACHE_MANAGER,
          useValue: { get: async () => undefined, set: async () => undefined },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    // Same pipe as main.ts.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (db) await db.drop();
  }, 60_000);

  const tokenCreated = (at: number) =>
    db.dataSource.getRepository(Token).insert({
      sale_address: 'ct_sale',
      name: 'TKN',
      symbol: 'TKN',
      created_at: new Date(at),
    });

  beforeEach(() => db.dataSource.query('TRUNCATE transactions, token'));

  describe('GET /tokens/:address/transactions', () => {
    // Four hourly candles.
    const range = `start_date=${new Date(START).toISOString()}&end_date=${new Date(START + 4 * HOUR).toISOString()}`;
    const candles = (query = '') => get(`/TKN/transactions?${range}&${query}`);
    const prices = (rows: any[]) =>
      rows.map(({ quote }) => [quote.open, quote.high, quote.low, quote.close]);

    beforeEach(async () => {
      await tokenCreated(START - DAY);
      await trade(START - 2 * HOUR, '1', '10');
      await trade(START + HOUR + 1, '2', '20');
      await trade(START + HOUR + 2, '4', '40');
      await trade(START + HOUR + 3, '3', '30');
      await trade(START + 4 * HOUR + 1, '8', '80');
    });

    it('fills quiet hours with the last price before them', async () => {
      const rows = await candles();

      expect(prices(rows)).toEqual([
        ['1', '1', '1', '1'],
        ['1', '4', '2', '3'],
        ['3', '3', '3', '3'],
        ['3', '3', '3', '3'],
      ]);
      expect(rows[1]).toMatchObject({
        timeOpen: new Date(START + HOUR).toISOString(),
        timeClose: new Date(START + 2 * HOUR - 1).toISOString(),
        timeHigh: new Date(START + HOUR + 2).toISOString(),
        timeLow: new Date(START + HOUR + 1).toISOString(),
        quote: {
          convertedTo: 'ae',
          symbol: 'TKN',
          volume: 15,
          market_cap: '300',
          total_supply: '1000',
        },
      });
    });

    it('leaves quiet hours out in normal mode', async () => {
      expect(prices(await candles('mode=normal'))).toEqual([
        ['2', '4', '2', '3'],
      ]);
    });

    it('converts to the requested currency, in any case', async () => {
      const [candle] = await candles('mode=normal&convertTo=USD');

      expect(candle.quote).toMatchObject({
        convertedTo: 'usd',
        high: '40',
        low: '20',
        close: '30',
        market_cap: '3000',
      });
    });

    it('covers the last two days by default, down to 1-minute candles', async () => {
      for (const interval of [3600, 60]) {
        const now = Date.now();
        const rows = await get(`/TKN/transactions?interval=${interval}`);

        const opened = Date.parse(rows[0].timeOpen);
        expect(Math.abs(now - 2 * DAY - opened)).toBeLessThan(10_000);
        expect(Date.parse(rows.at(-1).timeClose)).toBeGreaterThanOrEqual(
          now - 1,
        );
      }
    });

    it('returns a candle for each of the 3,000 intervals it allows', async () => {
      const end = new Date(START + 3_000 * 60_000).toISOString();

      const rows = await get(
        `/TKN/transactions?interval=60&start_date=${new Date(START).toISOString()}&end_date=${end}`,
      );

      expect(rows).toHaveLength(3_000);
    });

    it('orders high and low by value', async () => {
      // 10 sorts before 9 as text.
      await trade(START + 2 * HOUR + 1, '9');
      await trade(START + 2 * HOUR + 2, '10');

      const [, , candle] = await candles();

      expect(candle.quote).toMatchObject({ high: '10', low: '9' });
    });

    it('tells prices one aetto apart', async () => {
      const prices = ['02', '03', '01'].map(
        (end) => `1.0000000000000000${end}`,
      );
      for (const [index, price] of prices.entries()) {
        await trade(START + 2 * HOUR + index, price);
      }

      const [, , candle] = await candles();

      expect(candle.quote).toMatchObject({ high: prices[1], low: prices[2] });
    });

    it.each([0, 1])(
      'leaves trade %i, without a rate, out of high and low',
      async (unpriced) => {
        const inUsd = ['20', '30', '10'];
        inUsd.splice(unpriced, 0, null);
        for (const [index, usd] of inUsd.entries()) {
          await trade(START + 2 * HOUR + index, '1', usd);
        }

        const [, , candle] = await candles('convertTo=usd');

        expect(candle).toMatchObject({
          timeHigh: new Date(
            START + 2 * HOUR + inUsd.indexOf('30'),
          ).toISOString(),
          timeLow: new Date(
            START + 2 * HOUR + inUsd.indexOf('10'),
          ).toISOString(),
          quote: { high: '30', low: '10' },
        });
      },
    );

    it('reports no volume for quiet hours', async () => {
      const volumes = (await candles()).map(({ quote }) => quote.volume);

      expect(volumes).toEqual([0, 15, 0, 0]);
    });
  });

  it('GET /tokens/:address/history pages candles from the newest', async () => {
    await tokenCreated(START);
    await trade(START, '1');
    await trade(START + DAY, '2');

    const closes = async (query: string) =>
      (await get(`/TKN/history?limit=1&${query}`)).map(
        ({ quote }) => quote.close,
      );

    expect(await closes('page=1')).toEqual(['2']);
    expect(await closes('page=2')).toEqual(['1']);
    expect(await closes('page=3')).toEqual([]);
    expect(await closes('page=0')).toEqual(['2']);
  });

  it('GET /tokens/:address/history returns at most 100 candles', async () => {
    await tokenCreated(START);
    for (let day = 1; day <= 101; day++) {
      await trade(START + day * DAY, String(day));
    }

    const rows = await get('/TKN/history?interval=86400&limit=1000000');

    expect(rows).toHaveLength(100);
    expect(rows[0].quote.close).toBe('2');
    expect(rows.at(-1).quote.close).toBe('101');
  });

  describe('GET /tokens/preview/:address', () => {
    const series = async (interval: string) => {
      const { result, timeframe } = await get(
        `/preview/TKN?interval=${interval}`,
      );
      return {
        timeframe,
        prices: result.map(({ last_price }) => last_price),
      };
    };
    // Read once per test: the hour may turn between two trades.
    let thisHour: number;
    beforeEach(() => {
      thisHour = Math.floor(Date.now() / HOUR) * HOUR;
    });
    // Mid-hour, so trades minutes apart share an hourly bucket.
    const hoursAgo = (hours: number) => thisHour - hours * HOUR + HOUR / 2;

    it('keeps the last price of each hour in the window', async () => {
      await tokenCreated(hoursAgo(100 * 24));
      await trade(hoursAgo(9 * 24), '9');
      await trade(hoursAgo(5), '1');
      await trade(hoursAgo(5) + 60_000, '2');
      await trade(hoursAgo(5) + 120_000, 'NaN');
      await trade(hoursAgo(3), '3');

      expect(await series('7d')).toEqual({
        timeframe: '7 days',
        prices: ['2', '3'],
      });
      expect(await series('30d')).toEqual({
        timeframe: '30 days',
        prices: ['9', '2', '3'],
      });
    });

    it('starts at the creation of a token younger than the window', async () => {
      await tokenCreated(hoursAgo(6));
      await trade(hoursAgo(5), '1');
      await trade(hoursAgo(3), '3');

      expect((await series('7d')).prices).toEqual(['1', '1', '3']);
    });

    it('falls back to the last four trades of a quiet token', async () => {
      await tokenCreated(START - 400 * DAY);
      for (const price of ['1', '2', '3', '4', '5']) {
        await trade(START - 300 * DAY + Number(price) * HOUR, price);
      }

      expect((await series('1d')).prices).toEqual(['2', '3', '4', '5']);
    });

    it('spans the whole life of the token for all-time', async () => {
      await tokenCreated(START - 400 * DAY);
      await trade(START - 300 * DAY, '1');
      await trade(START - 100 * DAY, '2');
      await trade(hoursAgo(3), '3');

      expect(await series('all-time')).toEqual({
        timeframe: 'all time',
        prices: ['1', '1', '2', '3'],
      });
    });

    it.each([
      ['rising', ['1', '2'], '#2EB88A'],
      ['falling', ['2', '1'], '#E14E4E'],
    ])('draws a %s price in its colour', async (_, [first, last], colour) => {
      await tokenCreated(START - 400 * DAY);
      await trade(hoursAgo(5), first);
      await trade(hoursAgo(3), last);

      const image = await get(
        `/preview/TKN/sparkline.svg?background=${encodeURIComponent('"><script>')}`,
      );

      expect(image.toString()).toContain(colour);
      expect(image.toString()).not.toContain('script');
    });
  });
});
