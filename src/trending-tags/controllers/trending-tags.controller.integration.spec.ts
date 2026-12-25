import 'dotenv/config';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { repositories, startHttpApp } from '@/test/harness/http';
import { TokenRank } from '@/tokens/entities/token-rank.entity';
import { Token } from '@/tokens/entities/token.entity';
import { TrendingTag } from '../entities/trending-tags.entity';
import { ApiKeyGuard } from '../guards/api-key.guard';
import { TrendingTagsService } from '../services/trending-tags.service';
import { TrendingTagsController } from './trending-tags.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

d('Trending tags API (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;

  const http = () => request(app.getHttpServer());
  const list = async (query = '') =>
    (await http().get(`/trending-tags?${query}`).expect(200)).body;
  const tags = async (query = '') =>
    (await list(query)).items.map(({ tag }) => tag);

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [TrendingTag, Token, TokenRank],
      migrations: [],
    });
    const { dataSource } = db;
    await dataSource.synchronize();
    await dataSource.getRepository(Token).insert([
      { sale_address: 'ct_hero', name: 'HERO', symbol: 'HERO' },
      { sale_address: 'ct_dog', name: 'DOG', symbol: 'DOG' },
    ]);
    await dataSource
      .getRepository(TokenRank)
      .insert({ sale_address: 'ct_hero', rank: 12 });
    app = await startHttpApp(
      {
        controllers: [TrendingTagsController],
        providers: [
          TrendingTagsService,
          ...repositories(dataSource, TrendingTag),
        ],
      },
      (builder) =>
        builder
          .overrideGuard(ApiKeyGuard)
          .useValue({ canActivate: () => true }),
    );
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.getRepository(TrendingTag).clear();
    await db.dataSource.getRepository(TrendingTag).insert(
      [
        { tag: 'SUPER-HERO', score: 9, source: 'x' },
        { tag: 'HERO', score: 100, source: 'github' },
        { tag: 'ПРИВЕТ', score: 20, source: 'facebook' },
      ].map((tag, day) => ({
        ...tag,
        created_at: new Date(Date.UTC(2026, 0, 3 - day)),
      })),
    );
  });

  describe('GET /trending-tags', () => {
    it('sorts by score, highest first, or as requested', async () => {
      expect(await tags()).toEqual(['HERO', 'ПРИВЕТ', 'SUPER-HERO']);
      expect(await tags('order_direction=ASC')).toEqual([
        'SUPER-HERO',
        'ПРИВЕТ',
        'HERO',
      ]);
      // Stored in the opposite order.
      for (const field of ['source', 'created_at']) {
        expect(await tags(`order_by=${field}&order_direction=ASC`)).toEqual([
          'ПРИВЕТ',
          'HERO',
          'SUPER-HERO',
        ]);
      }
    });

    it('comes with the token of the same name and its rank', async () => {
      const [hero, other] = (await list()).items;

      expect(hero.token).toMatchObject({ sale_address: 'ct_hero', rank: 12 });
      expect(other.token).toBeNull();
    });

    it('finds a part of a tag', async () => {
      expect(await tags('search=hero')).toEqual(['HERO', 'SUPER-HERO']);
      expect(await tags(`search=${encodeURIComponent('ВЕТ')}`)).toEqual([
        'ПРИВЕТ',
      ]);
      expect(await tags(`search=${'a'.repeat(100)}`)).toEqual([]);
    });

    it('serves pages of 100 by default', async () => {
      expect((await list()).meta).toMatchObject({
        currentPage: 1,
        itemsPerPage: 100,
      });
      expect(await tags('page=2&limit=1')).toEqual(['ПРИВЕТ']);
    });

    it.each([
      ['page=0', 'Page must be greater than or equal to 1'],
      ['limit=0', 'Limit must be between 1 and 100'],
      ['limit=101', 'Limit must be between 1 and 100'],
      ['order_by=tag', 'Invalid order_by value: tag'],
      ['order_direction=down', 'Invalid order_direction value: down'],
      [`search=${'a'.repeat(101)}`, 'search must be at most 100 characters'],
    ])('refuses %s', async (query, message) => {
      const { body } = await http().get(`/trending-tags?${query}`).expect(400);
      expect(body.message).toBe(message);
    });
  });

  describe('GET /trending-tags/:tag', () => {
    it.each([
      ['superHero', 'SUPER-HERO'],
      ['hero', 'HERO'],
      ['привет', 'ПРИВЕТ'],
    ])('finds %s however it is written', async (written, tag) => {
      const { body } = await http()
        .get(`/trending-tags/${encodeURIComponent(written)}`)
        .expect(200);
      expect(body.tag).toBe(tag);
    });

    it('answers 404 for an unknown tag', async () => {
      const { body } = await http().get('/trending-tags/villain').expect(404);
      expect(body.message).toBe('Trending tag not found');
    });
  });

  // Who may call it is covered by api-key.guard.e2e.spec.ts.
  describe('POST /trending-tags', () => {
    const send = async (items: { tag: string; score: string }[]) =>
      (
        await http()
          .post('/trending-tags')
          .send({ provider: 'x', items })
          .expect(201)
      ).body;

    it('replaces the tags, one per spelling', async () => {
      expect(
        await send([
          { tag: 'moonShot', score: '50' },
          { tag: 'dog', score: '7' },
          { tag: 'Moon-Shot', score: '60' },
          { tag: '!!!', score: '99' },
        ]),
      ).toEqual({
        message: 'Trending tags processing completed',
        results: {
          created: 2,
          updated: 1,
          total_processed: 4,
          errors: ['Tag "!!!" resulted in empty normalized tag'],
        },
      });
      expect((await list()).items).toMatchObject([
        { tag: 'MOON-SHOT', score: 60, source: 'x', token: null },
        { tag: 'DOG', score: 7, source: 'x', token: { name: 'DOG' } },
      ]);
    });

    it('stores a score as sent', async () => {
      await send([
        { tag: 'dog', score: '0.4' },
        { tag: 'moon', score: '0.45' },
        { tag: 'big', score: '95.5' },
      ]);

      expect((await list()).items).toMatchObject([
        { tag: 'BIG', score: 95.5 },
        { tag: 'MOON', score: 0.45 },
        { tag: 'DOG', score: 0.4 },
      ]);
    });

    it('skips a score that is not a number', async () => {
      const { results } = await send([
        { tag: 'dog', score: '95.5oops' },
        { tag: 'cat', score: 'Infinity' },
        { tag: 'fox', score: ' ' },
        { tag: 'moon', score: '7' },
      ]);

      expect(results).toMatchObject({
        created: 1,
        errors: [
          'Tag "dog" has an invalid score "95.5oops"',
          'Tag "cat" has an invalid score "Infinity"',
          'Tag "fox" has an invalid score " "',
        ],
      });
      expect(await tags()).toEqual(['MOON']);
    });

    it('keeps the tags when none of the new ones can be stored', async () => {
      await send([
        { tag: 'dog', score: 'high' },
        { tag: '!!!', score: '9' },
      ]);

      expect(await tags()).toHaveLength(3);
    });

    it('keeps the tags when none are sent', async () => {
      await send([]);

      expect(await tags()).toHaveLength(3);
    });

    it.each([
      { items: [] },
      { provider: 'x' },
      { provider: 'x', items: [{ tag: 'dog' }] },
      { provider: 'x', items: [{ tag: 'dog', score: 7 }] },
    ])('refuses %j and keeps the tags', async (body) => {
      await http().post('/trending-tags').send(body).expect(400);

      expect(await tags()).toHaveLength(3);
    });
  });
});
