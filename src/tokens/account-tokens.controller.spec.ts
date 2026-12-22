import { encode, Encoding } from '@aeternity/aepp-sdk';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { CommunityFactoryService } from '@/ae/community-factory.service';
import { AccountTokensController } from './account-tokens.controller';
import { TokenHolder } from './entities/token-holders.entity';
import { Token } from './entities/token.entity';
import { TokensService } from './tokens.service';

const alice = encode(Buffer.alloc(32, 1), Encoding.AccountAddress);

// The listings themselves are covered by
// account-tokens.controller.integration.spec.ts.
describe('AccountTokensController without a database', () => {
  let app: INestApplication;

  beforeAll(async () => {
    // Empty stubs: a request that got past validation would fail with a 500.
    const module = await Test.createTestingModule({
      controllers: [AccountTokensController],
      providers: [
        getRepositoryToken(TokenHolder),
        getRepositoryToken(Token),
        CommunityFactoryService,
        TokensService,
      ].map((provide) => ({ provide, useValue: {} })),
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(() => app.close());

  it.each([
    'page=0',
    'limit=0',
    'limit=101',
    'limit=ten',
    'order_by=address',
    'order_by=balance;DROP TABLE token',
    'order_direction=sideways',
    'factory_address=ct_nope',
    'creator_address=ak_nope',
    'owner_address=ak_nope',
  ])('answers 400 for %s', (query) =>
    request(app.getHttpServer())
      .get(`/accounts/${alice}/tokens?${encodeURI(query)}`)
      .expect(400),
  );

  it('answers 400 for a malformed account', () =>
    request(app.getHttpServer()).get('/accounts/ak_nope/tokens').expect(400));
});
