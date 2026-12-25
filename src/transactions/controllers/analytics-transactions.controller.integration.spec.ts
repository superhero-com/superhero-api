import 'dotenv/config';
import { encode, Encoding } from '@aeternity/aepp-sdk';
import { INestApplication } from '@nestjs/common';
import moment from 'moment';
import request from 'supertest';
import { AePricingService } from '@/ae-pricing/ae-pricing.service';
import { stopClock } from '@/test/harness/clock';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { repositories, startHttpApp } from '@/test/harness/http';
import { TokenHolder } from '@/tokens/entities/token-holders.entity';
import { Token } from '@/tokens/entities/token.entity';
import { TokensService } from '@/tokens/tokens.service';
import { Transaction } from '../entities/transaction.entity';
import { AnalyticsTransactionsController } from './analytics-transactions.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const contract = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.ContractAddress);
const account = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.AccountAddress);
const [alice, bob, carol] = [1, 2, 3].map(account);
const CAT = contract(1);
const DOG = contract(2);
const CAT_TOKEN = contract(3);

d('Trade analytics API (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;

  const http = (path: string) =>
    request(app.getHttpServer()).get(`/analytics/${path}`);
  const get = async (path: string) => (await http(path).expect(200)).body;
  const day = (date: string) => moment(date).format('YYYY-MM-DD');

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Transaction, Token, TokenHolder],
      migrations: [],
    });
    const { dataSource } = db;
    await dataSource.synchronize();
    await dataSource.getRepository(Token).insert([
      { sale_address: CAT, address: CAT_TOKEN, name: 'CAT', symbol: 'CAT' },
      { sale_address: DOG, name: 'DOG', symbol: 'DOG' },
    ]);
    const trade = (
      sale_address: string,
      createdAt: string,
      address: string,
      amount_ae: string,
      market_cap_ae: string | null = null,
    ) => ({
      tx_hash: `th_${createdAt}_${address}_${sale_address}`,
      sale_address,
      tx_type: 'buy',
      block_height: 1,
      address,
      amount_ae,
      market_cap_ae,
      created_at: moment(createdAt).toDate(),
    });
    await dataSource
      .getRepository(Transaction)
      .insert([
        trade(CAT, '2026-03-02T23:59:59', alice, '1000', '5'),
        trade(CAT, '2026-03-03T00:00:00', alice, '1.5', '10'),
        trade(DOG, '2026-03-03T10:00:00', alice, '2', '200'),
        trade(CAT, '2026-03-03T23:59:59', bob, 'NaN', '20'),
        trade(DOG, '2026-03-10T09:00:00', carol, '4', 'NaN'),
        trade(DOG, '2026-03-10T10:00:00', bob, '8'),
      ]);

    const stub = {} as any;
    app = await startHttpApp({
      controllers: [AnalyticsTransactionsController],
      providers: [
        ...repositories(dataSource, Transaction, Token),
        { provide: AePricingService, useValue: stub },
        {
          provide: TokensService,
          useValue: new TokensService(
            dataSource.getRepository(Token),
            dataSource.getRepository(TokenHolder),
            stub,
            stub,
            stub,
            stub,
            stub,
            stub,
            stub,
            stub,
            stub,
            stub,
            stub,
          ),
        },
      ],
    });
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.drop();
  }, 60_000);

  beforeEach(() => {
    stopClock(moment('2026-03-10T12:00:00').toDate());
  });
  afterEach(() => jest.useRealTimers());

  describe('GET /analytics/daily-trade-volume', () => {
    const volumes = async (query = '') =>
      (await get(`daily-trade-volume?${query}`)).map((row) => [
        day(row.date),
        Number(row.volume_ae),
        Number(row.transaction_count),
      ]);

    it('covers the last 7 whole days and today by default, newest first', async () => {
      // A trade without a known amount counts as a trade of 0 AE.
      expect(await volumes()).toEqual([
        ['2026-03-10', 12, 2],
        ['2026-03-03', 3.5, 3],
      ]);
    });

    it('covers the requested range, its last day included', async () => {
      expect(
        await volumes('start_date=2026-03-02&end_date=2026-03-03'),
      ).toEqual([
        ['2026-03-03', 3.5, 3],
        ['2026-03-02', 1000, 1],
      ]);
      expect(
        await volumes('start_date=2026-03-02&end_date=2026-03-02'),
      ).toEqual([['2026-03-02', 1000, 1]]);
      expect(
        await volumes('start_date=2026-03-04&end_date=2026-03-09'),
      ).toEqual([]);
    });

    it.each([
      ['sale address', `token_address=${CAT}`],
      ['token address', `token_address=${CAT_TOKEN}`],
      ['name', 'token_address=cat'],
    ])('narrows to one token by its %s', async (_, query) => {
      expect(await volumes(query)).toEqual([['2026-03-03', 1.5, 2]]);
    });

    it('is empty for a token that does not exist', async () => {
      expect(await volumes('token_address=ct_unknown')).toEqual([]);
    });

    it('narrows to one account, also within a token', async () => {
      expect(await volumes(`account_address=${bob}`)).toEqual([
        ['2026-03-10', 8, 1],
        ['2026-03-03', 0, 1],
      ]);
      expect(
        await volumes(`account_address=${bob}&token_address=${DOG}`),
      ).toEqual([['2026-03-10', 8, 1]]);
    });

    it.each([
      'start_date=soon',
      'end_date=soon',
      'start_date=2026-02-30',
      'end_date=2026-02-30',
      'account_address=bob',
    ])('refuses %s', (query) =>
      http(`daily-trade-volume?${query}`).expect(400),
    );
  });

  describe('GET /analytics/daily-unique-active-users', () => {
    const users = async (query = '') =>
      (await get(`daily-unique-active-users?${query}`)).map((row) => [
        day(row.date),
        Number(row.active_users),
      ]);

    it('counts each trader once a day', async () => {
      expect(await users()).toEqual([
        ['2026-03-10', 2],
        ['2026-03-03', 2],
      ]);
      expect(await users(`token_address=${DOG}`)).toEqual([
        ['2026-03-10', 2],
        ['2026-03-03', 1],
      ]);
    });

    it('is empty for a token that does not exist', async () => {
      expect(await users('token_address=ct_unknown')).toEqual([]);
    });

    it('covers the requested range, its last day included', async () => {
      expect(await users('start_date=2026-03-02&end_date=2026-03-03')).toEqual([
        ['2026-03-03', 2],
        ['2026-03-02', 1],
      ]);
      expect(await users('start_date=2026-03-02&end_date=2026-03-02')).toEqual([
        ['2026-03-02', 1],
      ]);
      await http('daily-unique-active-users?end_date=soon').expect(400);
      await http('daily-unique-active-users?start_date=2026-02-30').expect(400);
      await http('daily-unique-active-users?end_date=2026-02-30').expect(400);
    });
  });

  describe('GET /analytics/total-unique-users', () => {
    const total = async (...addresses: string[]) =>
      (
        await get(
          `total-unique-users?${addresses
            .map((address) => `token_sale_addresses=${address}`)
            .join('&')}`,
        )
      ).total_users;

    it('counts the traders of all tokens or of some', async () => {
      expect(await total()).toBe(3);
      expect(await total(CAT)).toBe(2);
      expect(await total(CAT, contract(99))).toBe(2);
      expect(await total(CAT, DOG)).toBe(3);
    });

    it('is zero for tokens that do not exist', async () => {
      expect(await total(contract(98))).toBe(0);
    });

    it('takes at most 100 tokens', async () => {
      const many = (count: number) =>
        Array.from({ length: count }, (_, i) => `ct_${i}`);

      expect(await total(...many(100))).toBe(0);
      const { body } = await http(
        `total-unique-users?token_sale_addresses=${many(101).join(
          '&token_sale_addresses=',
        )}`,
      ).expect(400);
      expect(body.message).toBe(
        'Too many token_sale_addresses: max 100 per request (got 101)',
      );
    });
  });

  // Its caching and concurrency are covered by the unit spec.
  describe('GET /analytics/daily-market-cap-sum', () => {
    it('adds up the last known market cap of every token at the end of each day', async () => {
      const from = 'daily-market-cap-sum?start_date=2026-03-01&end_date=';
      const sums = [
        { date: '2026-03-01', sum: 0 },
        { date: '2026-03-02', sum: 5 },
        { date: '2026-03-03', sum: 220 },
      ];

      expect(await get(`${from}2026-03-03`)).toEqual(sums);
      expect(await get(`${from}2026-03-02`)).toEqual(sums.slice(0, 2));
    });

    it('serves today by default', async () => {
      expect(await get('daily-market-cap-sum')).toEqual([
        { date: '2026-03-10', sum: 20 },
      ]);
    });
  });
});
