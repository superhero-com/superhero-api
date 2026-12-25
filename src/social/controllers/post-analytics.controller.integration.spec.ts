import 'dotenv/config';
import { encode, Encoding } from '@aeternity/aepp-sdk';
import { INestApplication } from '@nestjs/common';
import moment from 'moment';
import request from 'supertest';
import { Account } from '@/account/entities/account.entity';
import { ProfileCache } from '@/profile/entities/profile-cache.entity';
import { ProfileReadService } from '@/profile/services/profile-read.service';
import { stopClock } from '@/test/harness/clock';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { startHttpApp } from '@/test/harness/http';
import { Token } from '@/tokens/entities/token.entity';
import { PostAnalytic } from '../entities/post-analytic.entity';
import { Post } from '../entities/post.entity';
import { Topic } from '../entities/topic.entity';
import { CacheDailyPostAnalyticsService } from '../services/cache-daily-post-analytics.service';
import { PostAnalyticsController } from './post-analytics.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const account = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.AccountAddress);
const [alice, bob] = [1, 2].map(account);

d('Post analytics API (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;
  let profiles: ProfileReadService;

  const http = (path: string) =>
    request(app.getHttpServer()).get(`/posts/analytics${path}`);
  const get = async (path: string) => (await http(path).expect(200)).body;

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Post, Topic, Token, PostAnalytic, Account, ProfileCache],
      migrations: [],
    });
    const { dataSource } = db;
    await dataSource.synchronize();
    await dataSource
      .getRepository(Account)
      .insert({ address: alice, chain_name: 'alice.chain' });

    const topics: Record<string, Topic> = {};
    const topic = async (name: string) =>
      (topics[name] ??= await dataSource.getRepository(Topic).save({ name }));
    const post = async (
      id: string,
      sender_address: string,
      createdAt: string,
      tags: string[],
      extra: Partial<Post> = {},
    ) =>
      dataSource.getRepository(Post).save({
        id,
        tx_hash: `th_${id}`,
        tx_args: [],
        sender_address,
        contract_address: 'ct_posts',
        type: 'post',
        content: id,
        total_comments: 0,
        created_at: moment(createdAt).toDate(),
        topics: await Promise.all(tags.map(topic)),
        ...extra,
      });
    const reply = { post_id: 'edge' };

    // A day with more posters and topics than one answer holds.
    for (let i = 10; i < 21; i++) {
      await post(`busy${i}`, account(i), '2025-01-01T12:00:00', [`busy${i}`]);
    }
    await post('before', alice, '2026-02-27T23:59:59', ['ae']);
    await post('edge', alice, '2026-02-28T00:00:00', ['ae'], {
      total_comments: 3,
    });
    await post('reply1', bob, '2026-03-09T13:00:00', ['ae'], reply);
    await post('reply2', bob, '2026-03-09T14:00:00', [], reply);
    await post('new', bob, '2026-03-09T16:00:00', ['ae', 'defi'], {
      total_comments: 1,
    });
    await post('today', alice, '2026-03-10T10:00:00', ['defi']);
    await post('hidden', alice, '2026-03-10T11:00:00', ['defi'], {
      is_hidden: true,
    });

    profiles = new ProfileReadService(
      dataSource.getRepository(ProfileCache),
      dataSource.getRepository(Account),
      { isConfigured: () => false } as any,
      { config: { enabled: false } } as any,
    );
    app = await startHttpApp({
      controllers: [PostAnalyticsController],
      providers: [
        { provide: ProfileReadService, useValue: profiles },
        {
          provide: CacheDailyPostAnalyticsService,
          // As a factory's value it is not started, so it caches nothing.
          useValue: Object.assign(
            new CacheDailyPostAnalyticsService(
              dataSource.getRepository(PostAnalytic),
              dataSource.getRepository(Post),
            ),
            { onModuleInit: undefined },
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
    stopClock(moment('2026-03-10T15:00:00').toDate());
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('GET /posts/analytics', () => {
    it('covers the last 10 whole days and today by default', async () => {
      const row = (
        date: string,
        total_posts: number,
        total_comments: number,
        cumulative_total_posts: number,
        avg_comments_per_post: number,
      ) => ({
        date,
        total_posts,
        total_comments,
        total_all: total_posts + total_comments,
        total_unique_posters: 1,
        cumulative_total_posts,
        avg_comments_per_post,
      });

      expect(await get('')).toEqual([
        row('2026-02-28', 1, 0, 13, 3),
        row('2026-03-09', 1, 2, 14, 1),
        row('2026-03-10', 1, 0, 15, 0),
      ]);
    });

    it('covers whole days, of one author on request', async () => {
      const days = async (query: string) =>
        (await get(`?${query}`)).map((row) => [
          row.date,
          row.total_all,
          row.cumulative_total_posts,
        ]);

      expect(await days('start_date=2026-02-27&end_date=2026-03-09')).toEqual([
        ['2026-02-27', 1, 12],
        ['2026-02-28', 1, 13],
        ['2026-03-09', 3, 14],
      ]);
      expect(await days(`end_date=2026-03-09&sender_address=${alice}`)).toEqual(
        [['2026-02-28', 1, 2]],
      );
      expect(await days('start_date=2026-03-10&end_date=2026-03-10')).toEqual([
        ['2026-03-10', 1, 15],
      ]);
    });
  });

  it.each(['', '/top-posters', '/top-topics'])(
    'GET /posts/analytics%s refuses dates that are invalid or in the wrong order',
    async (path) => {
      const message = async (query: string) =>
        (await http(`${path}?${query}`).expect(400)).body.message;

      expect(await message('start_date=2026-13-45')).toBe(
        'start_date/end_date must be valid dates',
      );
      expect(await message('end_date=2026-13-45')).toBe(
        'start_date/end_date must be valid dates',
      );
      expect(await message('start_date=2026-03-02&end_date=2026-03-01')).toBe(
        'Start date must be before end date',
      );
    },
  );

  it('GET /posts/analytics/past-24-hours counts up to this moment', async () => {
    expect(await get('/past-24-hours')).toMatchObject({
      total_posts: 2,
      total_comments: 0,
      total_unique_posters: 2,
      cumulative_total_posts: 15,
      avg_comments_per_post: 0.5,
    });
    expect(await get(`/past-24-hours?sender_address=${bob}`)).toMatchObject({
      total_posts: 1,
      cumulative_total_posts: 1,
    });
  });

  describe('GET /posts/analytics/top-posters', () => {
    const row = (address: string, posts: number, comments: number) => ({
      sender_address: address,
      total_posts: posts,
      total_comments: comments,
      total_all: posts + comments,
    });

    it('ranks the authors of the last 10 days by posts and comments, with their names', async () => {
      expect(await get('/top-posters')).toEqual([
        { ...row(bob, 1, 2), public_name: bob },
        { ...row(alice, 2, 0), public_name: 'alice.chain' },
      ]);
    });

    it('covers the requested whole days', async () => {
      expect(
        await get('/top-posters?start_date=2026-02-27&end_date=2026-02-28'),
      ).toMatchObject([row(alice, 2, 0)]);
      expect(
        await get('/top-posters?start_date=2026-03-01&end_date=2026-03-02'),
      ).toEqual([]);
    });

    it('serves 10 authors, or as many as asked', async () => {
      const range = 'start_date=2025-01-01&end_date=2025-01-01';

      expect(await get(`/top-posters?${range}`)).toHaveLength(10);
      expect(await get(`/top-posters?${range}&limit=11`)).toHaveLength(11);
      expect(await get(`/top-posters?${range}&limit=1`)).toHaveLength(1);
    });

    it('falls back to the addresses when the profiles cannot be read', async () => {
      jest
        .spyOn(profiles, 'getProfilesByAddresses')
        .mockRejectedValue(new Error('connection lost'));

      expect(
        (await get('/top-posters')).map(({ public_name }) => public_name),
      ).toEqual([bob, alice]);
    });
  });

  describe('GET /posts/analytics/top-topics', () => {
    const top = async (query = '') =>
      (await get(`/top-topics?${query}`)).map((row) => [
        row.topic_name,
        row.post_count,
      ]);

    it('ranks the topics of the last 10 days by posts', async () => {
      expect(await top()).toEqual([
        ['ae', 3],
        ['defi', 2],
      ]);
    });

    it('covers the requested whole days and number of topics', async () => {
      expect(await top('start_date=2026-02-27&end_date=2026-02-28')).toEqual([
        ['ae', 2],
      ]);
      expect(await top('limit=1')).toEqual([['ae', 3]]);
      expect(
        await top('start_date=2025-01-01&end_date=2025-01-01'),
      ).toHaveLength(10);
    });
  });
});
