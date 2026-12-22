import 'dotenv/config';
import { encode, Encoding } from '@aeternity/aepp-sdk';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import request from 'supertest';
import { CommunityFactoryService } from '@/ae/community-factory.service';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { AccountTokensController } from './account-tokens.controller';
import { TokenHolder } from './entities/token-holders.entity';
import { TokenRank } from './entities/token-rank.entity';
import { Token } from './entities/token.entity';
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

d('GET /accounts/:address/tokens (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;

  const list = async (address: string, query = '') =>
    (
      await request(app.getHttpServer())
        .get(`/accounts/${address}/tokens?${query}`)
        .expect(200)
    ).body;
  const holdings = async (address: string, query?: string) =>
    (await list(address, query)).items.map(({ token, balance }) => [
      token.name,
      balance,
    ]);

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Token, TokenHolder, TokenRank],
      migrations: [],
    });
    const { dataSource } = db;
    await dataSource.synchronize();

    const token = (name: string, extra: Partial<Token> = {}) => ({
      sale_address: `ct_sale_${name}`,
      address: `ct_aex9_${name}`,
      name,
      symbol: name,
      factory_address: FACTORY,
      creator_address: bob,
      owner_address: bob,
      ...extra,
    });
    await dataSource
      .getRepository(Token)
      .insert([
        token('APPLE', { creator_address: alice }),
        token('PINEAPPLE'),
        token('SOLD', { creator_address: alice, owner_address: alice }),
        token('HIDDEN', { unlisted: true, owner_address: alice }),
        token('LEGACY', { factory_address: PREVIOUS_FACTORY }),
      ]);
    const holder = (address: string, name: string, balance: string) => ({
      id: `${address}_${name}`,
      address,
      aex9_address: `ct_aex9_${name}`,
      balance: new BigNumber(balance),
    });
    // 9 sorts after 10 as text.
    await dataSource
      .getRepository(TokenHolder)
      .insert([
        holder(alice, 'APPLE', '9'),
        holder(alice, 'PINEAPPLE', '10'),
        holder(alice, 'SOLD', '0'),
        holder(alice, 'HIDDEN', '1'),
        holder(alice, 'LEGACY', '50'),
        holder(bob, 'APPLE', '700'),
      ]);
    await dataSource.getRepository(TokenRank).insert([
      { sale_address: 'ct_sale_APPLE', rank: 7 },
      { sale_address: 'ct_sale_HIDDEN', rank: 8 },
    ]);

    const factory = { getCurrentFactory: async () => ({ address: FACTORY }) };
    const stub = {} as any;
    const module = await Test.createTestingModule({
      controllers: [AccountTokensController],
      providers: [
        {
          provide: getRepositoryToken(TokenHolder),
          useValue: dataSource.getRepository(TokenHolder),
        },
        {
          provide: getRepositoryToken(Token),
          useValue: dataSource.getRepository(Token),
        },
        { provide: CommunityFactoryService, useValue: factory },
        {
          provide: TokensService,
          useValue: new TokensService(
            dataSource.getRepository(Token),
            ...([stub, stub, stub, stub, stub, stub, stub, stub] as const),
            factory as any,
            stub,
            stub,
            stub,
          ),
        },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (db) await db.drop();
  }, 60_000);

  describe('holdings', () => {
    it("are the account's own on the current factory, largest first, without sold ones", async () => {
      const page = await list(alice);

      expect(
        page.items.map(({ address, balance, token }) => [
          address,
          balance,
          token.name,
        ]),
      ).toEqual([
        [alice, '10', 'PINEAPPLE'],
        [alice, '9', 'APPLE'],
        [alice, '1', 'HIDDEN'],
      ]);
      expect(page.meta.totalItems).toBe(3);
    });

    it('show the rank of listed tokens that have one', async () => {
      const { items } = await list(alice);

      expect(items.map(({ token }) => token.rank)).toEqual([
        undefined,
        7,
        undefined,
      ]);
    });

    it('can be sorted, searched, paged and read from another factory', async () => {
      expect(await holdings(alice, 'order_direction=ASC')).toEqual([
        ['HIDDEN', '1'],
        ['APPLE', '9'],
        ['PINEAPPLE', '10'],
      ]);
      expect(await holdings(alice, 'search=apple')).toEqual([
        ['PINEAPPLE', '10'],
        ['APPLE', '9'],
      ]);
      expect(await holdings(alice, 'limit=1&page=2')).toEqual([['APPLE', '9']]);
      expect(
        await holdings(alice, `factory_address=${PREVIOUS_FACTORY}`),
      ).toEqual([['LEGACY', '50']]);
    });

    it('are empty for an account that never held a token', async () => {
      expect((await list(account(9))).items).toEqual([]);
    });
  });

  // These list the tokens themselves, held or not.
  describe('tokens by role', () => {
    const byName = (rows: string[][]) => rows.sort();

    it('lists created tokens with what the creator still holds', async () => {
      expect(byName(await holdings(alice, `creator_address=${alice}`))).toEqual(
        [
          ['APPLE', '9'],
          ['SOLD', '0'],
        ],
      );
    });

    it('lists owned tokens, ranked like holdings', async () => {
      const { items } = await list(alice, `owner_address=${alice}`);

      expect(items.map(({ token }) => [token.name, token.rank]).sort()).toEqual(
        [
          ['HIDDEN', undefined],
          ['SOLD', undefined],
        ],
      );
    });

    it('lists tokens created or owned when both are asked for', async () => {
      expect(
        byName(
          await holdings(
            alice,
            `creator_address=${alice}&owner_address=${alice}`,
          ),
        ),
      ).toEqual([
        ['APPLE', '9'],
        ['HIDDEN', '1'],
        ['SOLD', '0'],
      ]);
    });

    it('is empty for an account that created none', async () => {
      expect(
        (await list(account(9), `creator_address=${account(9)}`)).items,
      ).toEqual([]);
    });
  });
});
