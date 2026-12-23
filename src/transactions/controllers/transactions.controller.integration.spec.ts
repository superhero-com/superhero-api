import 'dotenv/config';
import { encode, Encoding } from '@aeternity/aepp-sdk';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import BigNumber from 'bignumber.js';
import request from 'supertest';
import { CommunityFactoryService } from '@/ae/community-factory.service';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import {
  installTransactionPriceColumns,
  priceJson,
  TEST_RATES,
} from '@/test/harness/transaction-prices';
import { TokenRank } from '@/tokens/entities/token-rank.entity';
import { Token, UNRANKED_TOKEN_RANK } from '@/tokens/entities/token.entity';
import { TokensService } from '@/tokens/tokens.service';
import { CurrencyRates } from '@/utils/types';
import { Transaction } from '../entities/transaction.entity';
import { tradePriceColumns } from '../utils/transaction-prices';
import { TransactionsController } from './transactions.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const account = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.AccountAddress);
const txHash = (id: number) => encode(Buffer.alloc(32, id), Encoding.TxHash);
const alice = account(1);
const bob = account(2);

const price = (ae: string) => JSON.parse(priceJson(ae));
const PRICES = {
  amount: price('3'),
  unit_price: price('0.15'),
  previous_buy_price: price('0.1'),
  buy_price: price('0.2'),
  market_cap: price('24'),
};
// How prices are stored is not part of a response.
const internalFields = (trade: object) =>
  Object.keys(trade).filter((key) => /_ae$|^rate_/.test(key));

d('Transactions API (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;

  const list = async (query = '') =>
    (
      await request(app.getHttpServer())
        .get(`/transactions${query}`)
        .expect(200)
    ).body;
  const hashes = (page: { items: { tx_hash: string }[] }) =>
    page.items.map(({ tx_hash }) => tx_hash);

  // Trade n happened in minute n.
  const trade = (n: number, sale_address: string, address: string) => ({
    tx_hash: txHash(n),
    sale_address,
    address,
    tx_type: 'buy',
    block_height: n,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, n)),
    ...tradePriceColumns(
      {
        amount: new BigNumber('3'),
        unit_price: new BigNumber('0.15'),
        previous_buy_price: new BigNumber('0.1'),
        buy_price: new BigNumber('0.2'),
        market_cap: new BigNumber('24'),
      },
      TEST_RATES as CurrencyRates,
    ),
  });

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Transaction, Token, TokenRank],
      migrations: [],
    });
    const { dataSource } = db;
    await dataSource.synchronize();
    await installTransactionPriceColumns(dataSource);

    const token = (name: string, factory_address: string) => ({
      sale_address: `ct_sale_${name}`,
      address: `ct_aex9_${name}`,
      name,
      symbol: name,
      factory_address,
    });
    await dataSource
      .getRepository(Token)
      .insert([
        token('RANKED', 'ct_factory'),
        token('NEW', 'ct_factory'),
        token('OLD', 'ct_previous_factory'),
      ]);
    await dataSource
      .getRepository(TokenRank)
      .insert({ sale_address: 'ct_sale_RANKED', rank: 3 });
    await dataSource
      .getRepository(Transaction)
      .insert([
        trade(2, 'ct_sale_NEW', bob),
        trade(4, 'ct_sale_OLD', alice),
        trade(1, 'ct_sale_RANKED', alice),
        trade(3, 'ct_sale_RANKED', bob),
      ]);

    const factory = {
      getCurrentFactory: async () => ({ address: 'ct_factory' }),
    };
    const stub = {} as any;
    const module = await Test.createTestingModule({
      controllers: [TransactionsController],
      providers: [
        {
          provide: getRepositoryToken(Transaction),
          useValue: dataSource.getRepository(Transaction),
        },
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
        { provide: CommunityFactoryService, useValue: factory },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (db) await db.drop();
  }, 60_000);

  it("lists the current factory's trades, newest first", async () => {
    const page = await list();

    expect(hashes(page)).toEqual([txHash(3), txHash(2), txHash(1)]);
    expect(page.meta).toEqual({
      totalItems: 3,
      itemCount: 3,
      itemsPerPage: 100,
      totalPages: 1,
      currentPage: 1,
    });
    expect(page.items[0]).not.toHaveProperty('token');
    for (const trade of page.items) {
      expect(trade).toMatchObject(PRICES);
      expect(internalFields(trade)).toEqual([]);
    }
  });

  it('pages without overlap', async () => {
    expect(hashes(await list('?limit=2'))).toEqual([txHash(3), txHash(2)]);
    expect(hashes(await list('?limit=2&page=2'))).toEqual([txHash(1)]);
    expect(hashes(await list('?limit=2&page=3'))).toEqual([]);
  });

  it.each(['ct_sale_OLD', 'ct_aex9_OLD', 'OLD', 'old'])(
    'lists the trades of one token, whatever its factory: %s',
    async (token) => {
      expect(hashes(await list(`?token_address=${token}`))).toEqual([
        txHash(4),
      ]);
    },
  );

  it('lists the trades of one account with their tokens', async () => {
    const page = await list(`?account_address=${bob}`);

    expect(
      page.items.map(({ tx_hash, address, token }) => ({
        tx_hash,
        address,
        token: [token.name, token.rank],
      })),
    ).toEqual([
      { tx_hash: txHash(3), address: bob, token: ['RANKED', 3] },
      {
        tx_hash: txHash(2),
        address: bob,
        token: ['NEW', UNRANKED_TOKEN_RANK],
      },
    ]);
  });

  it('combines the token and account filters', async () => {
    expect(
      hashes(await list(`?token_address=RANKED&account_address=${alice}`)),
    ).toEqual([txHash(1)]);
  });

  it('adds the tokens to a plain listing on request', async () => {
    const { items } = await list('?includes=token');

    expect(items.map(({ token }) => token.sale_address)).toEqual([
      'ct_sale_RANKED',
      'ct_sale_NEW',
      'ct_sale_RANKED',
    ]);
  });

  describe('GET /transactions/by-hash', () => {
    const byHash = (hash: string) =>
      request(app.getHttpServer()).get(`/transactions/by-hash?tx_hash=${hash}`);

    it('returns the trade with its price objects', async () => {
      const { body } = await byHash(txHash(1)).expect(200);

      expect(body).toMatchObject({
        tx_hash: txHash(1),
        sale_address: 'ct_sale_RANKED',
        address: alice,
        ...PRICES,
      });
      expect(internalFields(body)).toEqual([]);
    });

    it('answers 404 for a hash that is not indexed, and indexes nothing', async () => {
      const { body } = await byHash(txHash(99)).expect(404);

      expect(body.message).toBe(
        `Transaction with hash ${txHash(99)} not found`,
      );
      expect(await db.dataSource.getRepository(Transaction).count()).toBe(4);
    });
  });
});
