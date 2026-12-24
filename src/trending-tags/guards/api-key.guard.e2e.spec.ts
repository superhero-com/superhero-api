/**
 * The admin write endpoints, the trending-tags feed and the DEX listing
 * switch, are protected only by the shared key in TRENDING_TAGS_API_KEY.
 * Requests go through a real HTTP server, with the key read from the
 * environment at boot as in a deployment, so these specs cover the routes
 * actually being guarded as well as the guard itself.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

const KEY = 'admin-key-0123456789abcdef-XYZ';
const TOKEN = 'ct_25cqTw85wkF5cbcozmHHUCuybnfH9WaRZXSgEcNNXG9LsCJWTN';
const FEED = { provider: 'x', items: [{ tag: 'blockchain', score: '95.5' }] };

const ORIGINAL_KEY = process.env.TRENDING_TAGS_API_KEY;

type Running = {
  app: INestApplication;
  createTrendingTags: jest.Mock;
  setListed: jest.Mock;
};

// The key is read once at module load, so each environment needs fresh
// modules. dotenv is stubbed so a developer's .env can't supply the key.
async function startApp(envKey: string | undefined): Promise<Running> {
  jest.resetModules();
  jest.doMock('dotenv/config', () => ({}));
  if (envKey === undefined) {
    delete process.env.TRENDING_TAGS_API_KEY;
  } else {
    process.env.TRENDING_TAGS_API_KEY = envKey;
  }
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { Test } = require('@nestjs/testing');
  const { ValidationPipe } = require('@nestjs/common');
  const { getRepositoryToken } = require('@nestjs/typeorm');
  const {
    TrendingTagsController,
  } = require('../controllers/trending-tags.controller');
  const { TrendingTagsService } = require('../services/trending-tags.service');
  const { TrendingTag } = require('../entities/trending-tags.entity');
  const {
    DexTokensController,
  } = require('@/dex/controllers/dex-tokens.controller');
  const { DexTokenService } = require('@/dex/services/dex-token.service');
  const {
    DexTokenSummaryService,
  } = require('@/dex/services/dex-token-summary.service');
  const { PairHistoryService } = require('@/dex/services/pair-history.service');
  const { Pair } = require('@/dex/entities/pair.entity');
  /* eslint-enable @typescript-eslint/no-require-imports */

  const createTrendingTags = jest.fn(async (dto) => ({
    created: dto.items.length,
    updated: 0,
    errors: [],
  }));
  const setListed = jest.fn(async (address: string, listed: boolean) => ({
    address,
    listed,
  }));

  const moduleRef = await Test.createTestingModule({
    controllers: [TrendingTagsController, DexTokensController],
    providers: [
      { provide: TrendingTagsService, useValue: { createTrendingTags } },
      {
        provide: getRepositoryToken(TrendingTag),
        useValue: {
          findOne: async () => ({ tag: 'BLOCKCHAIN', score: 95.5 }),
        },
      },
      { provide: DexTokenService, useValue: { setListed } },
      { provide: getRepositoryToken(Pair), useValue: {} },
      { provide: DexTokenSummaryService, useValue: {} },
      { provide: PairHistoryService, useValue: {} },
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication({
    logger: false,
  });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  await app.init();
  return { app, createTrendingTags, setListed };
}

const postFeed = (app: INestApplication, headers: Record<string, string>) =>
  request(app.getHttpServer())
    .post('/api/trending-tags')
    .set(headers)
    .send(FEED);

const patchListed = (app: INestApplication, headers: Record<string, string>) =>
  request(app.getHttpServer())
    .patch(`/api/dex/tokens/${TOKEN}/listed`)
    .set(headers)
    .send({ listed: true });

const ROUTES = [
  { route: 'POST /api/trending-tags', call: postFeed, ok: 201 },
  {
    route: 'PATCH /api/dex/tokens/:address/listed',
    call: patchListed,
    ok: 200,
  },
];

afterAll(() => {
  if (ORIGINAL_KEY === undefined) delete process.env.TRENDING_TAGS_API_KEY;
  else process.env.TRENDING_TAGS_API_KEY = ORIGINAL_KEY;
  jest.resetModules();
});

describe('Admin API key (real HTTP)', () => {
  describe('with a key configured', () => {
    let running: Running;

    beforeAll(async () => {
      running = await startApp(KEY);
    });

    afterAll(async () => {
      await running?.app.close();
    });

    beforeEach(() => {
      running.createTrendingTags.mockClear();
      running.setListed.mockClear();
    });

    const writes = () =>
      running.createTrendingTags.mock.calls.length +
      running.setListed.mock.calls.length;

    describe.each(ROUTES)('$route', ({ call, ok }) => {
      it.each([
        { as: 'an x-api-key header', headers: { 'x-api-key': KEY } },
        { as: 'a Bearer token', headers: { authorization: `Bearer ${KEY}` } },
      ])('accepts the key as $as', async ({ headers }) => {
        await call(running.app, headers).expect(ok);

        expect(writes()).toBe(1);
      });

      it.each([
        { case: 'no key', headers: {} },
        { case: 'an empty key', headers: { 'x-api-key': '' } },
        {
          case: 'a wrong key of the same length',
          headers: { 'x-api-key': KEY.replace(/.$/, '!') },
        },
        { case: 'the key with a suffix', headers: { 'x-api-key': `${KEY}x` } },
        {
          case: 'a prefix of the key',
          headers: { 'x-api-key': KEY.slice(0, -1) },
        },
        {
          case: 'the key under another scheme',
          headers: { authorization: `Basic ${KEY}` },
        },
      ])('rejects $case with 401 and writes nothing', async ({ headers }) => {
        await call(running.app, headers).expect(401);

        expect(writes()).toBe(0);
      });
    });

    it('rejects an unauthenticated request before validating its body', async () => {
      await request(running.app.getHttpServer())
        .post('/api/trending-tags')
        .send({ provider: 'x', items: 'not-an-array', extra: true })
        .expect(401);
    });

    it('still validates the body of an authenticated request', async () => {
      await request(running.app.getHttpServer())
        .post('/api/trending-tags')
        .set('x-api-key', KEY)
        .send({ provider: 'x', items: [{ tag: '', score: '1' }] })
        .expect(400);

      expect(writes()).toBe(0);
    });

    it('passes the authenticated write through to the service', async () => {
      const res = await postFeed(running.app, { 'x-api-key': KEY }).expect(201);

      expect(running.createTrendingTags).toHaveBeenCalledWith(FEED);
      expect(res.body.results).toMatchObject({
        created: 1,
        total_processed: 1,
      });

      await patchListed(running.app, {
        authorization: `Bearer ${KEY}`,
      }).expect(200, { address: TOKEN, listed: true });
      expect(running.setListed).toHaveBeenCalledWith(TOKEN, true);
    });

    it('keeps reads public', async () => {
      await request(running.app.getHttpServer())
        .get('/api/trending-tags/blockchain')
        .expect(200);
    });
  });

  describe('with a 16-char key, the shortest allowed', () => {
    const SHORTEST = 'admin-key-16char';
    let running: Running;

    beforeAll(async () => {
      running = await startApp(SHORTEST);
    });

    afterAll(async () => {
      await running?.app.close();
    });

    it.each(ROUTES)('accepts it on $route', async ({ call, ok }) => {
      await call(running.app, { 'x-api-key': SHORTEST }).expect(ok);
    });
  });

  // A misconfigured deployment must fail closed rather than accept an empty
  // or guessable key.
  describe.each([
    { deployment: 'without a key', envKey: undefined },
    { deployment: 'with an empty key', envKey: '' },
    { deployment: 'with a 15-char key', envKey: 'short-key-12345' },
  ])('$deployment', ({ envKey }) => {
    let running: Running;

    beforeAll(async () => {
      running = await startApp(envKey);
    });

    afterAll(async () => {
      await running?.app.close();
    });

    describe.each(ROUTES)('$route', ({ call }) => {
      it.each([
        { case: 'no key', headers: {} },
        { case: 'an empty key', headers: { 'x-api-key': '' } },
        {
          case: 'an empty Bearer token',
          headers: { authorization: 'Bearer ' },
        },
        {
          case: 'the configured value',
          headers: { 'x-api-key': envKey ?? '' },
        },
        { case: 'an arbitrary key', headers: { 'x-api-key': KEY } },
      ])('rejects $case', async ({ headers }) => {
        await call(running.app, headers).expect(401);

        expect(running.createTrendingTags).not.toHaveBeenCalled();
        expect(running.setListed).not.toHaveBeenCalled();
      });
    });
  });
});
