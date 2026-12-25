import 'dotenv/config';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { repositories, startHttpApp } from '@/test/harness/http';
import { Token } from '@/tokens/entities/token.entity';
import { Post } from '../entities/post.entity';
import { Topic } from '../entities/topic.entity';
import { TopicsController } from './topics.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

d('Topics API (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;
  let aeternity: Topic;

  const http = (path: string) =>
    request(app.getHttpServer()).get(encodeURI(`/topics${path}`));
  const get = async (path: string) => (await http(path).expect(200)).body;
  const names = (topics: Topic[]) => topics.map(({ name }) => name);

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Post, Topic, Token],
      migrations: [],
    });
    await db.dataSource.synchronize();

    const topics = db.dataSource.getRepository(Topic);
    [aeternity] = await topics.save(
      [
        { name: 'aeternity', post_count: 9 },
        { name: 'governance', post_count: 100 },
        { name: 'привет', post_count: 20 },
        { name: '汉字', post_count: 10 },
      ].map((topic, i) => ({
        ...topic,
        created_at: new Date(Date.UTC(2026, 0, [2, 3, 4, 1][i])),
      })),
    );
    // Fills up the popular topics.
    await topics.insert(
      Array.from({ length: 17 }, (_, i) => ({
        name: `z${i}`,
        created_at: new Date(Date.UTC(2025, 0, 1)),
      })),
    );
    await db.dataSource.getRepository(Post).save({
      id: 'tagged',
      tx_hash: 'th_tagged',
      tx_args: [],
      sender_address: 'ak_author',
      contract_address: 'ct_posts',
      type: 'post',
      content: '#aeternity',
      total_comments: 0,
      topics: [aeternity],
    });

    app = await startHttpApp({
      controllers: [TopicsController],
      providers: repositories(db.dataSource, Topic),
    });
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.drop();
  }, 60_000);

  describe('GET /topics', () => {
    const first = async (query: string) =>
      names((await get(`?${query}`)).items).slice(0, 4);

    it('sorts by posts, most first, or as requested', async () => {
      expect(await first('')).toEqual([
        'governance',
        'привет',
        '汉字',
        'aeternity',
      ]);
      expect((await first('order_direction=ASC'))[0]).toMatch(/^z/);
      expect(await first('order_by=created_at')).toEqual([
        'привет',
        'governance',
        'aeternity',
        '汉字',
      ]);
      expect((await first('order_by=name&order_direction=ASC'))[0]).toBe(
        'aeternity',
      );
    });

    it('finds a part of a name', async () => {
      expect(await first('search=VERN')).toEqual(['governance']);
      expect(await first('search=汉')).toEqual(['汉字']);
      expect(await first(`search=${'a'.repeat(100)}`)).toEqual([]);
    });

    it('serves pages of 50 by default', async () => {
      expect((await get('')).meta).toMatchObject({
        currentPage: 1,
        itemsPerPage: 50,
        totalItems: 21,
      });
      expect(await first('page=2&limit=1')).toEqual(['привет']);
      expect((await get('?limit=100')).meta.itemsPerPage).toBe(100);
    });

    it.each([
      ['page=0', 'Page must be greater than or equal to 1'],
      ['limit=0', 'Limit must be between 1 and 100'],
      ['limit=101', 'Limit must be between 1 and 100'],
      ['order_by=id', 'Invalid order_by value: id'],
      ['order_direction=down', 'Invalid order_direction value: down'],
      [`search=${'a'.repeat(101)}`, 'search must be at most 100 characters'],
    ])('refuses %s', async (query, message) => {
      expect((await http(`?${query}`).expect(400)).body.message).toBe(message);
    });
  });

  // Posts come from the paged /posts?topic= instead; the full list was 4 MB
  // for #aeternity.
  it.each([
    ['name', () => '/name/aeternity'],
    ['name as id', () => '/aeternity'],
    ['id', () => `/${aeternity.id}`],
    ['id in capitals', () => `/${aeternity.id.toUpperCase()}`],
  ])('serves a topic by its %s without its posts', async (_, path) => {
    const topic = await get(path());

    expect(topic).toMatchObject({ id: aeternity.id, name: 'aeternity' });
    expect(topic).not.toHaveProperty('posts');
  });

  it.each(['/name/', '/'])(
    'finds a name in any case and script below /topics%s',
    async (path) => {
      expect(await get(`${path}GoVeRnAnCe `)).toMatchObject({
        name: 'governance',
      });
      expect(await get(`${path}ПРИВЕТ`)).toMatchObject({ name: 'привет' });
      expect(await get(`${path}汉字`)).toMatchObject({ name: '汉字' });
    },
  );

  it('answers 404 for a topic that does not exist', async () => {
    const id = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
    const message = async (path: string) =>
      (await http(path).expect(404)).body.message;

    expect(await message('/nothing')).toBe(
      'Topic with name "nothing" not found',
    );
    expect(await message(`/${id}`)).toBe(`Topic with ID "${id}" not found`);
    expect(await message('/name/nothing')).toBe(
      'Topic with name "nothing" not found',
    );
  });

  describe('GET /topics/popular/trending', () => {
    it('serves the 20 topics with the most posts', async () => {
      const popular = names(await get('/popular/trending'));

      expect(popular).toHaveLength(20);
      expect(popular.slice(0, 3)).toEqual(['governance', 'привет', '汉字']);
    });

    it('serves 1 to 100 topics on request', async () => {
      expect(names(await get('/popular/trending?limit=1'))).toEqual([
        'governance',
      ]);
      expect(await get('/popular/trending?limit=100')).toHaveLength(21);
      await http('/popular/trending?limit=0').expect(400);
      await http('/popular/trending?limit=101').expect(400);
    });
  });
});
