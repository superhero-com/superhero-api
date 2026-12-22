import { INestApplication, ValidationPipe } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { Token } from '@/tokens/entities/token.entity';
import { TokensService } from '@/tokens/tokens.service';
import { Transaction } from '../entities/transaction.entity';
import { TransactionHistoryService } from '../services/transaction-history.service';
import { HistoricalController } from './historical.controller';

// Requests that need no stored trades; the rest is in
// historical.controller.integration.spec.ts.
describe('HistoricalController without a database', () => {
  let app: INestApplication;

  const get = (path: string) =>
    request(app.getHttpServer()).get(`/tokens${path}`);

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [HistoricalController],
      providers: [
        TransactionHistoryService,
        // Empty stubs: a query would fail the request with a 500.
        { provide: getRepositoryToken(Transaction), useValue: {} },
        { provide: getRepositoryToken(Token), useValue: {} },
        { provide: getDataSourceToken(), useValue: {} },
        {
          provide: TokensService,
          useValue: {
            lookupToken: async (address: string) =>
              address === 'TKN' ? { sale_address: 'ct_sale' } : null,
          },
        },
        {
          provide: CACHE_MANAGER,
          useValue: { get: async () => undefined, set: async () => undefined },
        },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    // Same pipe as main.ts.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(() => app.close());

  it.each([
    '/TKN/transactions?start_date=garbage',
    '/TKN/transactions?end_date=garbage',
    '/TKN/transactions?interval=0',
    '/TKN/transactions?interval=hourly',
    '/TKN/transactions?interval=1&start_date=2000-01-01',
    '/TKN/transactions?convertTo=zzz',
    '/TKN/history?interval=0',
    '/TKN/history?convertTo=zzz',
    '/TKN/history?page=first',
    '/preview/null',
    '/preview/null/sparkline.svg',
  ])('answers 400 for %s', (path) => get(path).expect(400));

  it.each(['/NOPE/transactions', '/NOPE/history'])(
    'answers 404 for the unknown token in %s',
    (path) => get(path).expect(404),
  );

  it('previews an unknown token as empty', async () => {
    const { body } = await get('/preview/NOPE').expect(200);

    expect(body).toEqual({ result: [], timeframe: '' });
  });

  it('draws an unknown token as an empty image', async () => {
    const response = await get(
      '/preview/NOPE/sparkline.svg?width=80&height=20',
    ).expect(200);

    expect(response.headers['content-type']).toContain('image/svg+xml');
    expect(response.body.toString()).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="20" viewBox="0 0 80 20" fill="none"></svg>',
    );
  });
});
