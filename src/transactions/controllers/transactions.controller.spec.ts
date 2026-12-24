import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { CommunityFactoryService } from '@/ae/community-factory.service';
import { TokensService } from '@/tokens/tokens.service';
import { Transaction } from '../entities/transaction.entity';
import { TransactionsController } from './transactions.controller';

// The listings themselves are covered by
// transactions.controller.integration.spec.ts.
describe('TransactionsController without a database', () => {
  let app: INestApplication;
  const lookupToken = jest.fn();
  // Only building the query is allowed; running it would throw.
  const queryBuilder = {
    leftJoin: () => queryBuilder,
    orderBy: () => queryBuilder,
  };

  const get = (query: string) =>
    request(app.getHttpServer()).get(`/transactions${query}`);

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [TransactionsController],
      providers: [
        {
          provide: getRepositoryToken(Transaction),
          useValue: { createQueryBuilder: () => queryBuilder },
        },
        { provide: TokensService, useValue: { lookupToken } },
        { provide: CommunityFactoryService, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(() => app.close());

  beforeEach(() => lookupToken.mockReset());

  it.each([
    'limit=101',
    'limit=10000000',
    'limit=0',
    'limit=-1',
    'limit=ten',
    'page=0',
    'account_address=ak_nope',
  ])('answers 400 for %s before any lookup', async (query) => {
    await get(`?${query}`).expect(400);
    await get(`?token_address=TKN&${query}`).expect(400);

    expect(lookupToken).not.toHaveBeenCalled();
  });

  it.each(['', '?tx_hash=', '?tx_hash=th_nope', '?tx_hash=ak_nope'])(
    'answers 400 for by-hash%s',
    (query) => get(`/by-hash${query}`).expect(400),
  );

  it.each([
    ['is unknown', () => lookupToken.mockResolvedValue(null)],
    [
      'cannot be looked up',
      () => lookupToken.mockRejectedValue(new Error('mdw down')),
    ],
  ])('lists nothing for a token that %s', async (_, arrange) => {
    arrange();

    const { body } = await get('?token_address=NOPE&page=2&limit=5').expect(
      200,
    );

    expect(body).toEqual({
      items: [],
      meta: {
        totalItems: 0,
        itemCount: 0,
        itemsPerPage: 5,
        totalPages: 0,
        currentPage: 2,
      },
    });
  });
});
