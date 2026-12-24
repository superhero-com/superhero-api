import 'dotenv/config';
import { encode, Encoding } from '@aeternity/aepp-sdk';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { In } from 'typeorm';
import { CommunityFactoryService } from '@/ae/community-factory.service';
import { SocialGraphService } from '@/plugins/social-graph/social-graph.service';
import { ProfileReadService } from '@/profile/services/profile-read.service';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { Token } from '@/tokens/entities/token.entity';
import { Post } from '../entities/post.entity';
import { Topic } from '../entities/topic.entity';
import { PopularRankingService } from '../services/popular-ranking.service';
import { ReadsService } from '../services/reads.service';
import { PostsController } from './posts.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const alice = encode(Buffer.alloc(32, 1), Encoding.AccountAddress);
const bob = encode(Buffer.alloc(32, 2), Encoding.AccountAddress);

const ids = (response: request.Response) =>
  response.body.items.map((item: { id: string }) => item.id);

const tokenQuery = {
  leftJoinAndMapOne: () => tokenQuery,
  where: () => tokenQuery,
  andWhere: () => tokenQuery,
  orderBy: () => tokenQuery,
  getMany: async () => [],
};
const noTokens = { createQueryBuilder: () => tokenQuery };

d('GET /posts list (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;
  // Without a ranking the popular list falls back to the newest posts.
  const ranking: { getPopularPostsPage?: () => Promise<object> } = {};

  const get = (path: string) =>
    request(app.getHttpServer()).get(path).expect(200);
  const list = (query = '') =>
    request(app.getHttpServer()).get(`/posts?${query}`).expect(200);

  const post = (
    id: string,
    minute: number,
    topics: Topic[],
    extra: Partial<Post> = {},
  ) => ({
    id,
    tx_hash: `th_${id}`,
    tx_args: [],
    sender_address: alice,
    contract_address: 'ct_posts',
    type: 'post',
    content: id,
    total_comments: 0,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, minute)),
    topics,
    ...extra,
  });

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Post, Topic, Token],
      migrations: [],
    });
    await db.dataSource.synchronize();

    const [ae, aeternity, defi] = await db.dataSource
      .getRepository(Topic)
      .save([{ name: 'ae' }, { name: 'aeternity' }, { name: 'defi' }]);

    await db.dataSource.getRepository(Post).save([
      post('hidden', 50, [ae], { is_hidden: true }),
      post('newest', 40, [ae, aeternity, defi], {
        language: 'en',
        total_comments: 1,
      }),
      post('untagged', 30, [], {
        sender_address: bob,
        content: 'all about ae',
        language: 'zh',
        total_comments: 5,
      }),
      post('defi-only', 20, [defi], { language: 'en', total_comments: 3 }),
      post('oldest', 10, [ae, defi], { sender_address: bob }),
    ]);

    const module = await Test.createTestingModule({
      controllers: [PostsController],
      providers: [
        {
          provide: getRepositoryToken(Post),
          useValue: db.dataSource.getRepository(Post),
        },
        { provide: getRepositoryToken(Token), useValue: noTokens },
        { provide: PopularRankingService, useValue: ranking },
        { provide: ReadsService, useValue: { recordRead: jest.fn() } },
        {
          provide: CommunityFactoryService,
          useValue: {
            getCurrentFactory: async () => ({}),
            mapCollectionInfo: () => null,
          },
        },
        {
          provide: ProfileReadService,
          useValue: { getProfilesByAddresses: async () => [] },
        },
        { provide: SocialGraphService, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (db) await db.drop();
  }, 60_000);

  const all = ['newest', 'untagged', 'defi-only', 'oldest'];

  it('lists each visible post once, however many topics it has', async () => {
    const response = await list();

    expect(ids(response)).toEqual(all);
    expect(response.body.meta).toEqual({
      itemCount: 4,
      totalItems: 4,
      totalPages: 1,
      currentPage: 1,
    });
  });

  it('treats blank topics as no filter', async () => {
    const response = await list('topics=,%20,');

    expect(ids(response)).toEqual(all);
    expect(response.body.meta.totalItems).toBe(4);
  });

  it('pages without overlap', async () => {
    const first = await list('limit=3');
    const second = await list('limit=3&page=2');

    expect(ids(first)).toEqual(['newest', 'untagged', 'defi-only']);
    expect(ids(second)).toEqual(['oldest']);
    expect(first.body.meta).toMatchObject({ totalItems: 4, totalPages: 2 });
  });

  it.each([
    ['order_direction=ASC', ['oldest', 'defi-only', 'untagged', 'newest']],
    [
      'order_by=total_comments&order_direction=DESC',
      ['untagged', 'defi-only', 'newest', 'oldest'],
    ],
    [
      'order_by=total_comments&order_direction=ASC',
      ['oldest', 'newest', 'defi-only', 'untagged'],
    ],
  ])('orders by %s', async (query, expected) => {
    expect(ids(await list(query))).toEqual(expected);
  });

  it.each([
    ['language=en', ['newest', 'defi-only']],
    [`account_address=${bob}`, ['untagged', 'oldest']],
    [`account_address=${alice}&language=en`, ['newest', 'defi-only']],
  ])('filters by %s', async (query, expected) => {
    const response = await list(query);

    expect(ids(response)).toEqual(expected);
    expect(response.body.meta.totalItems).toBe(expected.length);
  });

  it.each([
    // Partial match: both "ae" and "aeternity" hit the first post.
    ['topics=ae', ['newest', 'oldest']],
    ['topics=defi,aeternity', ['newest', 'defi-only', 'oldest']],
    // Content or topic name: "untagged" only matches on its content.
    ['search=ae', ['newest', 'untagged', 'oldest']],
    ['search=ae&language=en', ['newest']],
    ['topics=defi&order_direction=ASC', ['oldest', 'defi-only', 'newest']],
  ])('matches topics with %s, one row per post', async (query, expected) => {
    const response = await list(query);

    expect(ids(response)).toEqual(expected);
    expect(response.body.meta.totalItems).toBe(expected.length);
  });

  it.each([
    // "hidden" is tagged ae too.
    ['topic=ae', ['newest', 'oldest']],
    ['topic=AETERNITY', ['newest']],
    // Exact, unlike topics=: no partial match.
    ['topic=aeternit', []],
    ['topic=defi', ['newest', 'defi-only', 'oldest']],
    ['topic=defi&order_direction=ASC', ['oldest', 'defi-only', 'newest']],
    [`topic=defi&account_address=${bob}`, ['oldest']],
    ['topic=defi&search=only', ['defi-only']],
    ['topic=defi&topics=aeternity', ['newest']],
  ])('matches an exact topic with %s', async (query, expected) => {
    const response = await list(query);

    expect(ids(response)).toEqual(expected);
    expect(response.body.meta.totalItems).toBe(expected.length);
  });

  it('pages an exact topic without overlap', async () => {
    const first = await list('topic=defi&limit=2');
    const second = await list('topic=defi&limit=2&page=2');

    expect(ids(first)).toEqual(['newest', 'defi-only']);
    expect(ids(second)).toEqual(['oldest']);
    expect(first.body.meta).toMatchObject({ totalItems: 3, totalPages: 2 });
  });

  it('rejects a topic with a leading #', async () => {
    await request(app.getHttpServer()).get('/posts?topic=%23ae').expect(400);
  });

  describe('an edited article', () => {
    const reference = `ipfs:superhero:articles:bafy${'a'.repeat(55)}`;
    const cover = `ipfs:superhero:images:bafy${'b'.repeat(55)}`;

    beforeAll(async () => {
      const [draft, dropped, added] = await db.dataSource
        .getRepository(Topic)
        .save([{ name: 'draft' }, { name: 'dropped' }, { name: 'added' }]);
      await db.dataSource.getRepository(Post).save([
        post('70_v3', 41, [draft, dropped], {
          media: [reference],
          content: 'First words on #SILVER',
          language: 'en',
        }),
        post('71_v3', 42, [draft, added], {
          media: [reference, cover, 'article-edit:70_v3'],
          content: 'Second words\n\nabout #GOLD',
          language: 'zh',
        }),
        post('72_v3', 43, [], { post_id: '71_v3', content: 'On the edit' }),
      ]);
    });

    afterAll(async () => {
      await db.dataSource.getRepository(Post).delete(['72_v3']);
      await db.dataSource.getRepository(Post).delete(['70_v3', '71_v3']);
      await db.dataSource
        .getRepository(Topic)
        .delete({ name: In(['draft', 'dropped', 'added']) });
    });

    it.each([
      ['', ['72_v3', '70_v3', ...all]],
      [`account_address=${alice}`, ['72_v3', '70_v3', 'newest', 'defi-only']],
      ['topic=draft', ['70_v3']],
      ['topics=draft', ['70_v3']],
    ])('is listed once with "%s"', async (query, expected) => {
      const response = await list(query);

      expect(ids(response)).toEqual(expected);
      expect(response.body.meta.totalItems).toBe(expected.length);
    });

    it.each([
      ['a topic an edit added', 'topic=added', ['70_v3']],
      [
        'a topic an edit added, with a search',
        'topic=added&search=first',
        ['70_v3'],
      ],
      ['a topic an edit dropped', 'topic=dropped', []],
      ['part of a topic an edit added', 'topics=adde', ['70_v3']],
      ['part of a topic an edit dropped', 'topics=droppe', []],
      [
        'topics an edit added, with a search',
        'topics=added&search=first',
        ['70_v3'],
      ],
      [
        'topics an edit dropped, with a search',
        'topics=dropped&search=first',
        [],
      ],
    ])('follows its newest version for %s', async (_, query, expected) => {
      const response = await list(query);

      expect(ids(response)).toEqual(expected);
      expect(response.body.meta.totalItems).toBe(expected.length);
    });

    it.each([
      ['search=first&language=en', ['70_v3']],
      ['search=first&language=zh', []],
      ['search=second&language=zh', ['70_v3']],
      ['search=second&language=en', []],
      // Without a search, the language of the listed post.
      ['language=zh', ['untagged']],
    ])('goes by the version that matched for %s', async (query, expected) => {
      const response = await list(query);

      expect(ids(response)).toEqual(expected);
      expect(response.body.meta.totalItems).toBe(expected.length);
    });

    it('is listed once when the popular ranking fails', async () => {
      const { body } = await get('/posts/popular');

      expect(body.items.map((item: Post) => item.id)).toEqual([
        '70_v3',
        ...all,
      ]);
      expect(body.meta.fallback).toBe(true);
    });

    it('carries its newest version when the popular ranking works', async () => {
      ranking.getPopularPostsPage = async () => ({
        items: await db.dataSource.getRepository(Post).findBy({ id: '70_v3' }),
        totalItems: 1,
      });
      try {
        const { body } = await get('/posts/popular');

        expect(body.meta).not.toHaveProperty('fallback');
        expect(body.items).toEqual([
          expect.objectContaining({
            id: '70_v3',
            article: expect.objectContaining({ title: 'Second words' }),
          }),
        ]);
      } finally {
        delete ranking.getPopularPostsPage;
      }
    });

    it.each([
      ['the words of its first version', 'search=first'],
      ['the words of its newest version', 'search=second'],
      ['words in both versions', 'search=words'],
      ['a topic of both versions', 'search=draft'],
    ])('is found once by %s', async (_, query) => {
      const response = await list(query);

      expect(ids(response)).toEqual(['70_v3']);
      expect(response.body.meta.totalItems).toBe(1);
    });

    it.each([
      ['another writer', { sender_address: bob }, null],
      [
        'a post without a document',
        { media: ['article-edit:70_v3'] },
        undefined,
      ],
      ['a reply', { post_id: 'oldest' }, null],
    ])('ignores an edit marker from %s', async (_, extra, article) => {
      const posts = db.dataSource.getRepository(Post);
      await posts.save(
        post('73_v3', 44, [], {
          media: [reference, 'article-edit:70_v3'],
          content: 'Forged',
          ...extra,
        }),
      );
      try {
        expect(ids(await list('search=forged'))).toEqual([]);
        expect((await get('/posts/70_v3')).body.article.title).toBe(
          'Second words',
        );
        // It still opens by its own id.
        expect((await get('/posts/73_v3')).body.article).toBe(article);
      } finally {
        await posts.delete('73_v3');
      }
    });

    it.each([
      ['the list', '/posts?topic=draft', ['SILVER', 'GOLD']],
      ['a search', '/posts?search=second', ['SILVER', 'GOLD']],
      ['the popular list', '/posts/popular', ['SILVER', 'GOLD']],
      ['its own page', '/posts/70_v3', ['SILVER', 'GOLD']],
      ['the page of its edit', '/posts/71_v3', ['GOLD']],
    ])('carries its newest version in %s', async (_, path, mentions) => {
      const { body } = await get(path);
      const item = body.items ? body.items[0] : body;

      expect(item.article).toEqual({
        id: '70_v3',
        reference,
        title: 'Second words',
        excerpt: 'about #GOLD',
        cover,
        published_at: '2026-01-01T00:41:00.000Z',
        updated_at: '2026-01-01T00:42:00.000Z',
        edited: true,
      });
      expect(
        item.trend_mentions.map((mention: { name: string }) => mention.name),
      ).toEqual(mentions);
    });

    it('leaves other posts without one', async () => {
      const { body } = await get('/posts/newest');
      expect(body).not.toHaveProperty('article');
    });

    it('still opens at the edit, with its comments', async () => {
      expect((await get('/posts/71_v3')).body.content).toMatch(/^Second words/);
      expect(ids(await get('/posts/71_v3/comments'))).toEqual(['72_v3']);
    });
  });

  describe('versions of an article', () => {
    const media = [`ipfs:superhero:articles:bafy${'a'.repeat(55)}`];

    const versions: [string, string, Partial<Post>?][] = [
      ['8_v3', 'Eight one'],
      ['9_v3', 'Eight two', { media: [...media, 'article-edit:8_v3'] }],
      ['10_v3', 'Eight three', { media: [...media, 'article-edit:8_v3'] }],
      ['20_v3', 'Never edited'],
      ['30_v3', 'Moderated', { is_hidden: true }],
      ['31_v3', 'Moderated edit', { media: [...media, 'article-edit:30_v3'] }],
      ['40_v3', 'Kept'],
      [
        '41_v3',
        'Withdrawn',
        { media: [...media, 'article-edit:40_v3'], is_hidden: true },
      ],
      // The media host is allowed, so the indexer keeps this URL.
      [
        '50_v3',
        'Crafted',
        { media: [...media, 'https://imgur.com/"article-edit:20_v3'] },
      ],
      // The id of a post whose number the indexer could not read.
      ['abcd1234_v3', 'Unnumbered'],
    ];

    beforeAll(async () => {
      const [nine, ten] = await db.dataSource
        .getRepository(Topic)
        .save([{ name: 'nine' }, { name: 'ten' }]);
      const topics: Record<string, Topic[]> = {
        '9_v3': [nine],
        '10_v3': [ten],
      };
      await db.dataSource
        .getRepository(Post)
        .save(
          versions.map(([id, content, extra], minute) =>
            post(id, minute, topics[id] ?? [], { media, content, ...extra }),
          ),
        );
    });

    afterAll(async () => {
      await db.dataSource
        .getRepository(Post)
        .delete(versions.map(([id]) => id));
      await db.dataSource
        .getRepository(Topic)
        .delete({ name: In(['nine', 'ten']) });
    });

    it.each([
      ['the newest of several edits, by number', '8_v3', 'Eight three', true],
      ['itself when it was never edited', '20_v3', 'Never edited', false],
      ['itself when its edit is hidden', '40_v3', 'Kept', false],
      ['itself despite a URL that holds a marker', '50_v3', 'Crafted', false],
    ])('shows %s', async (_, id, title, edited) => {
      const { body } = await get(`/posts/${id}`);

      expect(body.article).toMatchObject({ id, title, edited });
    });

    it.each([
      ['an edit of a hidden article', '31_v3'],
      ['an article without a post number', 'abcd1234_v3'],
    ])('shows no article for %s', async (_, id) => {
      expect((await get(`/posts/${id}`)).body.article).toBeNull();
    });

    it.each([
      ['search=two', ['8_v3']],
      ['search=three', ['8_v3']],
      ['search=nine', ['8_v3']],
      ['topic=nine', []],
      ['topic=ten', ['8_v3']],
      ['topics=nine,ten', ['8_v3']],
      ['search=moderated', []],
      ['search=withdrawn', []],
      ['search=crafted', ['50_v3']],
      ['search=unnumbered', ['abcd1234_v3']],
    ])('lists for %s', async (query, expected) => {
      const response = await list(query);

      expect(ids(response)).toEqual(expected);
      expect(response.body.meta.totalItems).toBe(expected.length);
    });

    it('sends article with comments too', async () => {
      const posts = db.dataSource.getRepository(Post);
      await posts.save([
        post('60_v3', 60, [], { post_id: '20_v3', media }),
        post('61_v3', 61, [], { post_id: '20_v3' }),
      ]);
      try {
        const { items } = (await get('/posts/20_v3/comments')).body;

        // A reply cannot be an article, whatever it carries.
        expect(items[0]).toMatchObject({ id: '60_v3', article: null });
        expect(items[1]).not.toHaveProperty('article');
      } finally {
        await posts.delete(['60_v3', '61_v3']);
      }
    });
  });

  describe('posts sharing a timestamp', () => {
    // Saved out of id order. A backward created_at index scan returns ties in
    // reverse insertion order, which would otherwise look like id DESC.
    const tied = ['tie-c', 'tie-a', 'tie-d', 'tie-b'];

    beforeAll(async () => {
      const [tie] = await db.dataSource
        .getRepository(Topic)
        .save([{ name: 'tie' }]);
      await db.dataSource
        .getRepository(Post)
        .save(tied.map((id) => post(id, 35, [tie])));
    });

    afterAll(async () => {
      await db.dataSource.getRepository(Post).delete(tied);
      await db.dataSource.getRepository(Topic).delete({ name: 'tie' });
    });

    it('pages an exact topic through them one by one', async () => {
      const seen: string[] = [];
      for (let page = 1; page <= tied.length; page += 1) {
        seen.push(...ids(await list(`topic=tie&limit=1&page=${page}`)));
      }

      expect(seen).toEqual(['tie-d', 'tie-c', 'tie-b', 'tie-a']);
    });
  });
});
