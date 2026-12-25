import 'dotenv/config';
import { INestApplication } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import moment from 'moment';
import request from 'supertest';
import { AePricingService } from '@/ae-pricing/ae-pricing.service';
import { CoinPrice } from '@/ae-pricing/entities/coin-price.entity';
import { CommunityFactoryService } from '@/ae/community-factory.service';
import { CURRENCIES } from '@/configs';
import { stopClock } from '@/test/harness/clock';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { repositories, startHttpApp } from '@/test/harness/http';
import { AnalyticTokensController } from './analytics-tokens.controller';
import { Token } from './entities/token.entity';

const d = process.env.DB_HOST ? describe : describe.skip;

d('Token analytics API (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;

  const get = async (path: string) =>
    (await request(app.getHttpServer()).get(`/analytics/${path}`).expect(200))
      .body;
  const store = (...tokens: [createdAt: string, extra?: Partial<Token>][]) =>
    db.dataSource.getRepository(Token).insert(
      tokens.map(([createdAt, extra], i) => ({
        sale_address: `ct_${i}`,
        name: `T${i}`,
        symbol: `T${i}`,
        factory_address: 'ct_current',
        created_at: moment(createdAt).toDate(),
        ...extra,
      })),
    );

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Token, CoinPrice],
      migrations: [],
    });
    await db.dataSource.synchronize();
    const prices = db.dataSource.getRepository(CoinPrice);
    await prices.insert({
      rates: Object.fromEntries(
        CURRENCIES.map(({ code }) => [code, code === 'usd' ? 0.5 : 2]),
      ) as any,
    });
    app = await startHttpApp({
      controllers: [AnalyticTokensController],
      providers: [
        ...repositories(db.dataSource, Token),
        {
          provide: AePricingService,
          useValue: new AePricingService({} as any, prices),
        },
        {
          provide: CommunityFactoryService,
          useValue: {
            getCurrentFactory: async () => ({ address: 'ct_current' }),
          },
        },
      ],
    });
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.drop();
  }, 60_000);

  beforeEach(() => db.dataSource.query('DELETE FROM token'));
  afterEach(() => jest.useRealTimers());

  describe('GET /analytics/daily-created-tokens-count', () => {
    const counts = async (query = '') =>
      (await get(`daily-created-tokens-count?${query}`)).map(
        ({ date, count }) => [moment(date).format('YYYY-MM-DD'), count],
      );

    it('counts the tokens of each day of the range, oldest first', async () => {
      await store(
        ['2026-01-09T23:59:59'],
        ['2026-01-10T00:00:00'],
        ...Array(10).fill(['2026-01-12T23:59:59']),
        ['2026-01-13T23:59:59'],
        ['2026-01-14T00:00:00'],
      );

      expect(await counts('start_date=2026-01-10&end_date=2026-01-13')).toEqual(
        [
          ['2026-01-10', 1],
          ['2026-01-12', 10],
          ['2026-01-13', 1],
        ],
      );
    });

    it('covers the last 7 whole days and today by default', async () => {
      stopClock(moment('2026-03-10T12:00:00').toDate());
      await store(
        ['2026-03-02T23:59:59'],
        ['2026-03-03T00:00:00'],
        ['2026-03-10T11:00:00'],
      );

      expect(await counts()).toEqual([
        ['2026-03-03', 1],
        ['2026-03-10', 1],
      ]);
    });

    it.each(['start_date', 'end_date'])('refuses an invalid %s', (param) =>
      request(app.getHttpServer())
        .get(`/analytics/daily-created-tokens-count?${param}=2026-13-45`)
        .expect(400, {
          message: 'start_date/end_date must be valid dates',
          error: 'Bad Request',
          statusCode: 400,
        }),
    );
  });

  describe('GET /analytics/total-market-cap', () => {
    it('adds up the listed tokens, in every currency', async () => {
      const cap = (market_cap: string, unlisted = false) =>
        ['2026-01-01', { market_cap: new BigNumber(market_cap), unlisted }] as [
          string,
          Partial<Token>,
        ];
      await store(cap('10'), cap('32.5'), cap('1000', true));

      expect(await get('total-market-cap')).toEqual({
        sum: '42.5',
        sum_data: {
          ae: '42.5',
          ...Object.fromEntries(CURRENCIES.map(({ code }) => [code, '85'])),
          usd: '21.25',
        },
      });
    });

    it('is zero without tokens', async () => {
      expect(await get('total-market-cap')).toMatchObject({
        sum: '0',
        sum_data: { ae: '0', usd: '0' },
      });
    });
  });

  it('GET /analytics/total-created-tokens counts the tokens of the current factory', async () => {
    await store(
      ['2026-01-01'],
      ['2026-01-01', { unlisted: true }],
      ['2026-01-01', { factory_address: 'ct_previous' }],
    );

    const { text } = await request(app.getHttpServer())
      .get('/analytics/total-created-tokens')
      .expect(200);
    expect(text).toBe('2');
  });
});
