import 'dotenv/config';
import { encode, Encoding } from '@aeternity/aepp-sdk';
import { getQueueToken } from '@nestjs/bull';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import request from 'supertest';
import { CommunityFactoryService } from '@/ae/community-factory.service';
import { ACTIVE_NETWORK, BCL_FACTORY } from '@/configs';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { TokenEligibilityCounts } from './entities/token-eligibility-counts.entity';
import { TokenHolder } from './entities/token-holders.entity';
import { TokenPerformance } from './entities/token-performance.entity';
import { TokenRank } from './entities/token-rank.entity';
import { TokenTradeEligibilityCounts } from './entities/token-trade-eligibility-counts.entity';
import { Token } from './entities/token.entity';
import { SYNC_TOKEN_HOLDERS_QUEUE } from './queues/constants';
import { TokenHoldersLockService } from './services/token-holders-lock.service';
import { TokensController } from './tokens.controller';
import { TokensService } from './tokens.service';

const d = process.env.DB_HOST ? describe : describe.skip;

const account = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.AccountAddress);
const contract = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.ContractAddress);
const alice = account(1);
const bob = account(2);
const FACTORY = contract(1);
const PREVIOUS_FACTORY = contract(2);
const WORDS = 'WORDS-ak_deployer';
const CHINESE = 'CHINESE-ak_deployer';

d('Tokens API (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;

  const get = async (path: string) =>
    (await request(app.getHttpServer()).get(`/tokens${path}`).expect(200)).body;
  const names = async (query = '') =>
    (await get(`?${query}`)).items.map(({ name }) => name);

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [
        Token,
        TokenHolder,
        TokenPerformance,
        TokenRank,
        TokenEligibilityCounts,
        TokenTradeEligibilityCounts,
      ],
      migrations: [],
    });
    const { dataSource } = db;
    await dataSource.synchronize();

    const token = (name: string, extra: Partial<Token> = {}) => ({
      sale_address: `ct_sale_${name}`,
      address: `ct_aex9_${name}`,
      name,
      symbol: name,
      collection: WORDS,
      factory_address: FACTORY,
      creator_address: bob,
      holders_count: 5,
      ...extra,
    });
    await dataSource.getRepository(Token).insert([
      token('ALPHA', {
        creator_address: alice,
        dao_balance: new BigNumber(9),
        trending_score: 1,
      }),
      token('ALPHABET', {
        dao_balance: new BigNumber(10),
        trending_score: 3,
      }),
      token('龙', { collection: CHINESE, trending_score: 2 }),
      token('LEGACY', { factory_address: PREVIOUS_FACTORY, collection: null }),
      token('HIDDEN', { unlisted: true, creator_address: alice }),
    ]);
    await dataSource.getRepository(TokenRank).insert([
      { sale_address: 'ct_sale_ALPHA', rank: 1 },
      { sale_address: 'ct_sale_ALPHABET', rank: 2 },
      { sale_address: 'ct_sale_龙', rank: 3 },
      { sale_address: 'ct_sale_LEGACY', rank: 4 },
    ]);
    const holder = (address: string, name: string, balance: string) => ({
      id: `${address}_${name}`,
      address,
      aex9_address: `ct_aex9_${name}`,
      balance: new BigNumber(balance),
    });
    await dataSource
      .getRepository(TokenHolder)
      .insert([
        holder(alice, 'ALPHA', '9'),
        holder(bob, 'ALPHA', '10'),
        holder(account(3), 'ALPHA', '0'),
        holder(alice, '龙', '1'),
        holder(alice, 'ALPHABET', '0'),
      ]);

    const collection = (id: string, name: string) => ({
      id,
      name,
      description: `${name} names`,
      allowed_name_length: '20',
      allowed_name_chars: [],
    });
    jest.replaceProperty(BCL_FACTORY, ACTIVE_NETWORK.networkId, {
      address: FACTORY,
      collections: {
        [WORDS]: collection(WORDS, 'WORDS'),
        [CHINESE]: collection(CHINESE, 'CHINESE'),
      },
    } as any);
    const factory = new CommunityFactoryService({} as any);
    const stub = {} as any;
    const module = await Test.createTestingModule({
      controllers: [TokensController],
      providers: [
        {
          provide: getRepositoryToken(Token),
          useValue: dataSource.getRepository(Token),
        },
        {
          provide: getRepositoryToken(TokenHolder),
          useValue: dataSource.getRepository(TokenHolder),
        },
        { provide: CommunityFactoryService, useValue: factory },
        {
          provide: TokensService,
          useValue: new TokensService(
            dataSource.getRepository(Token),
            dataSource.getRepository(TokenHolder),
            stub,
            stub,
            dataSource.getRepository(TokenEligibilityCounts),
            dataSource.getRepository(TokenTradeEligibilityCounts),
            stub,
            stub,
            stub,
            factory,
            stub,
            stub,
            stub,
          ),
        },
        {
          provide: CACHE_MANAGER,
          useValue: { get: async () => undefined, set: async () => undefined },
        },
        {
          provide: TokenHoldersLockService,
          useValue: { claimRefresh: async () => false },
        },
        { provide: getQueueToken(SYNC_TOKEN_HOLDERS_QUEUE), useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    jest.restoreAllMocks();
    if (db) await db.drop();
  }, 60_000);

  describe('GET /tokens', () => {
    it('lists every listed token by market cap rank', async () => {
      const page = await get('');

      expect(page.items.map(({ name, rank }) => [name, rank])).toEqual([
        ['ALPHA', 1],
        ['ALPHABET', 2],
        ['龙', 3],
        ['LEGACY', 4],
      ]);
      expect(page.meta).toMatchObject({ totalItems: 4, currentPage: 1 });
    });

    it('describes the collection of each token', async () => {
      const { items } = await get('');

      expect(items[2].collection_info).toEqual({
        id: CHINESE,
        name: 'CHINESE',
        description: 'CHINESE names',
        allowed_name_length: '20',
      });
      expect(items[3].collection_info).toBeNull();
    });

    it.each([
      ['search=alpha', ['ALPHA', 'ALPHABET']],
      [`factory_address=${PREVIOUS_FACTORY}`, ['LEGACY']],
      ['collection=Chinese', ['龙']],
      [`collection=${CHINESE}`, ['龙']],
      ['collection=ALL', ['ALPHA', 'ALPHABET', '龙', 'LEGACY']],
      [`creator_address=${alice}`, ['ALPHA']],
      // Not ALPHABET, which alice sold.
      [`owner_address=${alice}`, ['ALPHA', '龙']],
      [`owner_address=${alice}&search=alpha`, ['ALPHA']],
      ["search=' OR 1=1 --", []],
    ])('filters by %s', async (query, expected) => {
      expect(await names(encodeURI(query))).toEqual(expected);
    });

    it.each([
      ['order_by=name&order_direction=ASC&search=alpha', ['ALPHA', 'ALPHABET']],
      // 9 sorts after 10 as text.
      ['order_by=treasury&search=alpha', ['ALPHABET', 'ALPHA']],
      ['order_by=market_cap&order_direction=ASC&limit=1', ['LEGACY']],
      ['limit=2&page=2', ['龙', 'LEGACY']],
      // An unknown sort falls back to market cap.
      ['order_by=name;DROP TABLE token&limit=1', ['ALPHA']],
    ])('sorts and pages with %s', async (query, expected) => {
      expect(await names(encodeURI(query))).toEqual(expected);
    });

    it('lists only eligible tokens as trending, or all when none are', async () => {
      const trending = () => names('order_by=trending_score');
      expect(await trending()).toEqual(['ALPHABET', '龙', 'ALPHA', 'LEGACY']);

      await db.dataSource
        .getRepository(TokenEligibilityCounts)
        .insert({ symbol: 'ALPHA', post_count: 2 });
      await db.dataSource
        .getRepository(TokenTradeEligibilityCounts)
        .insert({ sale_address: 'ct_sale_ALPHA', trade_count: 3 });

      expect(await trending()).toEqual(['ALPHA']);
    });
  });

  it.each(['ct_sale_ALPHA', 'ct_aex9_ALPHA', 'ALPHA', 'alpha'])(
    'GET /tokens/%s finds the token',
    async (address) => {
      expect(await get(`/${address}`)).toMatchObject({
        sale_address: 'ct_sale_ALPHA',
        rank: 1,
        collection_info: { name: 'WORDS' },
      });
    },
  );

  describe('GET /tokens/:address/holders', () => {
    it('lists current holders, largest first', async () => {
      const page = await get('/ALPHA/holders');

      expect(
        page.items.map(({ address, balance }) => [address, balance]),
      ).toEqual([
        [bob, '10'],
        [alice, '9'],
      ]);
      expect(page.meta.totalItems).toBe(2);
    });

    it('answers 404 for an unknown token', () =>
      request(app.getHttpServer()).get('/tokens/NOPE/holders').expect(404));
  });

  it('GET /tokens/:address/trending-eligibility explains what is missing', async () => {
    const breakdown = await get(`/${encodeURI('龙')}/trending-eligibility`);

    expect(breakdown).toMatchObject({
      sale_address: 'ct_sale_龙',
      holders_count: 5,
      post_count: 0,
      trade_count: 0,
      passes: { holders: true, posts: false, trades: false, eligible: false },
    });
  });
});
