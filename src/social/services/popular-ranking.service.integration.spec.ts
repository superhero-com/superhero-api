import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { DataSource, SelectQueryBuilder } from 'typeorm';
import { Account } from '@/account/entities/account.entity';
import { PopularRankingContentItem } from '@/plugins/popular-ranking.interface';
import { stopClock } from '@/test/harness/clock';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { redisServer } from '@/test/harness/fake-redis';
import { SOCIAL_ENTITIES } from '@/test/harness/social-plugins';
import { Tip } from '@/tipping/entities/tip.entity';
import { TrendingTag } from '@/trending-tags/entities/trending-tags.entity';
import { PostReadsDaily } from '../entities/post-reads.entity';
import { Post } from '../entities/post.entity';
import { Topic } from '../entities/topic.entity';
import type { PostLanguageFilter } from '../utils/post-language.util';
import {
  PopularRankingService,
  PopularRankingWeightOverrides,
  PopularWindow,
} from './popular-ranking.service';

jest.mock('ioredis', () => jest.requireActual('@/test/harness/fake-redis'));

const d = process.env.DB_HOST ? describe : describe.skip;

const HOUR = 3_600_000;
const DAY = 24;
const NOW = new Date('2026-12-16T12:30:00Z');
const ARTICLE = `ipfs:superhero:articles:bafy${'a'.repeat(55)}`;

d('PopularRankingService (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let service: PopularRankingService;
  let polls: PopularRankingContentItem[];
  let serial: number;

  const newService = (getRankingCandidates = async () => polls) =>
    new PopularRankingService(
      ds.getRepository(Post),
      ds.getRepository(Tip),
      ds.getRepository(TrendingTag),
      ds.getRepository(PostReadsDaily),
      [{ name: 'poll', getRankingCandidates }],
    );

  const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
  const wait = (ms: number) => jest.setSystemTime(Date.now() + ms);

  const addPosts = (...posts: (Partial<Post> & { hours?: number })[]) =>
    ds.getRepository(Post).insert(
      posts.map(({ hours = DAY, ...post }) => ({
        tx_hash: `th_${post.id}`,
        tx_args: [],
        sender_address: `ak_${post.id}`,
        contract_address: 'ct_posts',
        type: 'post',
        content: 'The same words in every post',
        total_comments: 0,
        created_at: hoursAgo(hours),
        ...post,
      })) as any,
    );
  /** Replies to `parent` by someone else; the last one's id comes back. */
  const reply = async (
    parent: string,
    {
      count = 1,
      ...fields
    }: Partial<Post> & { hours?: number; count?: number } = {},
  ) => {
    const replies = Array.from({ length: count }, () => ({
      id: `reply${++serial}`,
      post_id: parent,
      sender_address: 'ak_fan',
      hours: 1,
      ...fields,
    }));
    await addPosts(...replies);
    return replies[count - 1].id;
  };
  const tip = (
    post: string,
    { from = 'ak_fan', amount = '1', hours = 1 } = {},
  ) =>
    ds.getRepository(Tip).insert({
      tx_hash: `th_tip${++serial}`,
      amount,
      sender: { address: from },
      receiver: { address: 'ak_author' },
      post: { id: post },
      created_at: hoursAgo(hours),
    });
  const read = (post: string, reads: number) =>
    ds
      .getRepository(PostReadsDaily)
      .insert({ post_id: post, date: '2026-12-16', reads });
  const poll = (id: string, hours: number) => ({
    id: `poll:${id}`,
    type: 'poll',
    created_at: hoursAgo(hours),
    sender_address: `ak_${id}`,
    content: 'The same words in every post',
    total_comments: 0,
  });

  const page = async ({
    window = 'all' as PopularWindow,
    limit = 10,
    offset = 0,
    max = undefined as number | undefined,
    weights = undefined as PopularRankingWeightOverrides | undefined,
    language = undefined as PostLanguageFilter | undefined,
    from = service,
  } = {}) => {
    const { items, totalItems } = await from.getPopularPostsPage(
      window,
      limit,
      offset,
      max,
      weights,
      language,
    );
    return { ids: items.map(({ id }) => id), totalItems };
  };
  // "med" is the default weight, but asking for it leaves out the daily shuffle.
  const DEFAULTS: PopularRankingWeightOverrides = { comments: 'med' };
  const ranked = async (options: Parameters<typeof page>[0] = {}) =>
    (await page({ weights: DEFAULTS, ...options })).ids;
  /**
   * The posts that come first at some hour of the next eight. Only ties change
   * with the hour, so a post that ranks higher leads alone.
   */
  const leaders = async () => {
    const first = new Set<string>();
    for (let hour = 0; hour < 8; hour++) {
      jest.setSystemTime(NOW.getTime() + hour * HOUR);
      first.add((await ranked())[0]);
    }
    return [...first].sort();
  };

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      entities: [...SOCIAL_ENTITIES, PostReadsDaily, TrendingTag],
      migrations: [],
    });
    ds = db.dataSource;
    await ds.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    stopClock(NOW);
    redisServer.reset();
    await ds.query(
      'TRUNCATE accounts, posts, tips, topics, post_reads_daily, trending_tags CASCADE',
    );
    await ds.getRepository(Account).insert(
      ['ak_a', 'ak_author', 'ak_fan', 'ak_other'].map((address) => ({
        address,
      })),
    );
    serial = 0;
    polls = [];
    service = newService();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('of two equal posts', () => {
    it.each<[string, () => Promise<unknown>]>([
      ['with a reply', () => reply('a')],
      [
        'with the longer thread, replies to replies included',
        async () => {
          await reply(await reply(await reply('a')));
          await reply('b', { count: 2 });
        },
      ],
      ['with a tip', () => tip('a')],
      [
        'tipped more',
        async () => {
          await tip('a', { amount: '5' });
          await tip('b', { amount: '1' });
        },
      ],
      [
        'tipped by more people',
        async () => {
          await tip('a');
          await tip('a', { from: 'ak_other' });
          await tip('b');
          await tip('b');
        },
      ],
      ['read more', () => read('a', 20)],
      [
        'on a trending topic, however it is spelled',
        async () => {
          const topic = await ds.getRepository(Topic).save({ name: 'BitCoin' });
          await ds.query('INSERT INTO post_topics VALUES ($1, $2)', [
            'a',
            topic.id,
          ]);
          await ds
            .getRepository(TrendingTag)
            .insert({ tag: 'BITCOIN', score: 100, source: 'x' });
        },
      ],
      [
        'with more to say',
        () =>
          ds
            .getRepository(Post)
            .update('a', { content: 'A longer thought. '.repeat(10) }),
      ],
      [
        'that is newer',
        () => ds.getRepository(Post).update('b', { created_at: hoursAgo(100) }),
      ],
    ])('the one %s leads', async (_case, setUp) => {
      await addPosts({ id: 'a' }, { id: 'b' });

      await setUp();

      expect(await leaders()).toEqual(['a']);
    });

    it.each<[string, () => Promise<unknown>]>([
      [
        "the author's own replies",
        () => reply('a', { sender_address: 'ak_a' }),
      ],
      ["the author's own tips", () => tip('a', { from: 'ak_a' })],
      [
        'a hidden reply and the replies to it',
        async () => reply(await reply('a', { is_hidden: true })),
      ],
      [
        'reads far beyond its replies and tips',
        async () => {
          await read('a', 10_000);
          await read('b', 100);
        },
      ],
      [
        'the Latin script',
        () =>
          ds
            .getRepository(Post)
            .update('b', { content: 'Одно и то же во всех записях' }),
      ],
    ])('%s give no lead', async (_case, setUp) => {
      await addPosts({ id: 'a' }, { id: 'b' });

      await setUp();

      expect(await leaders()).toEqual(['a', 'b']);
    });

    it.each<[string, (post: string, hours: number) => Promise<unknown>]>([
      ['replies', (post, hours) => reply(post, { hours, count: 30 })],
      [
        'tips',
        (post, hours) =>
          Promise.all(Array.from({ length: 30 }, () => tip(post, { hours }))),
      ],
    ])('the one whose %s are recent leads', async (_case, engage) => {
      await addPosts(
        { id: 'a', hours: 60 * DAY },
        { id: 'b', hours: 60 * DAY },
      );
      await engage('a', 1);
      await engage('b', 30 * DAY);
      await reply('a', { hours: 30 * DAY });
      await reply('b');

      expect(await leaders()).toEqual(['a']);
    });
  });

  it('ranks a few emoji below other posts without words', async () => {
    await addPosts(
      { id: 'a', content: '.....' },
      { id: 'b', content: '🎉🎉🎉ok' },
    );

    expect(await leaders()).toEqual(['a']);
  });

  it('lifts new posts above older ones that were answered once', async () => {
    await addPosts({ id: 'new' }, { id: 'old', hours: 9 * DAY });
    await reply('old', { hours: 8 * DAY });

    expect(await ranked()).toEqual(['new', 'old']);
  });

  it('sinks a post nobody answers any more until someone does', async () => {
    await addPosts(
      { id: 'old', hours: 40 * DAY },
      { id: 'quiet', hours: 11 * DAY },
    );
    await reply('old', { hours: 30 * DAY, count: 20 });
    expect(await ranked()).toEqual(['quiet', 'old']);

    await reply('old');

    expect(await ranked()).toEqual(['old', 'quiet']);
  });

  it('does not sink polls, whose last vote is unknown', async () => {
    await addPosts({ id: 'quiet', hours: 11 * DAY });
    polls = [poll('old', 40 * DAY)];

    expect(await ranked()).toEqual(['poll:old', 'quiet']);
  });

  it('ranks by what the reader finds important', async () => {
    await addPosts({ id: 'discussed' }, { id: 'tipped' });
    await reply('discussed', { count: 2 });
    await tip('tipped');

    expect(await ranked({ weights: { comments: 'high' } })).toEqual([
      'discussed',
      'tipped',
    ]);
    expect(await ranked({ weights: { comments: 'low' } })).toEqual([
      'tipped',
      'discussed',
    ]);
  });

  it('shuffles close posts anew each day, but not for a reader with own weights', async () => {
    const reads = [89, 55, 34, 21, 13, 8, 5, 3];
    await addPosts(...reads.map((count) => ({ id: `p${count}` })));
    for (const count of reads) await read(`p${count}`, count);
    const byReads = reads.map((count) => `p${count}`);

    const orders = new Set<string>();
    for (let day = 0; day < 5; day++) {
      const { ids } = await page();
      expect([...ids].sort()).toEqual([...byReads].sort());
      expect(await ranked()).toEqual(byReads);
      orders.add(ids.join());
      wait(DAY * HOUR);
    }
    expect(orders.size).toBe(5);
    expect(orders).not.toContain(byReads.join());
  });

  // Asking for weights ranks on the spot, the default feed serves a stored
  // ranking and Redis being down leaves the newest posts.
  describe.each<[string, () => Parameters<typeof page>[0]]>([
    ['with weights', () => ({ weights: DEFAULTS })],
    ['by default', () => ({})],
    [
      'without Redis',
      () => {
        redisServer.down = true;
        return {};
      },
    ],
  ])('the feed %s', (_case, options) => {
    it('has the visible posts, but no replies', async () => {
      await addPosts({ id: 'new', hours: 1 }, { id: 'old', hours: 100 });
      await addPosts({ id: 'hidden', is_hidden: true });
      await reply('new');

      expect(await page(options())).toEqual({
        ids: ['new', 'old'],
        totalItems: 2,
      });
    });

    it('has an edited article once', async () => {
      await addPosts(
        { id: '4_v3', hours: 2, media: [ARTICLE] },
        { id: '5_v3', hours: 1, media: [ARTICLE, 'article-edit:4_v3'] },
      );

      expect(await page(options())).toEqual({ ids: ['4_v3'], totalItems: 1 });
    });

    it('can be limited to a language', async () => {
      await addPosts(
        { id: 'zh', language: 'zh', hours: 1 },
        { id: 'en', language: 'en', hours: 2 },
        { id: 'none', hours: 3 },
      );
      const request = options();

      expect(await page({ ...request, language: 'en' })).toEqual({
        ids: ['en'],
        totalItems: 1,
      });
      expect(await page({ ...request, language: 'zh' })).toEqual({
        ids: ['zh'],
        totalItems: 1,
      });
      expect((await page(request)).totalItems).toBe(3);
    });

    it.each<[PopularWindow, string[]]>([
      ['24h', ['day']],
      ['7d', ['day', 'week']],
      ['all', ['day', 'week', 'month']],
    ])('of %s has the posts of that time', async (window, ids) => {
      await addPosts(
        { id: 'day', hours: 23 },
        { id: 'week', hours: 6 * DAY },
        { id: 'month', hours: 30 * DAY },
      );

      expect(await page({ ...options(), window })).toEqual({
        ids,
        totalItems: ids.length,
      });
    });

    it('is empty past its end', async () => {
      await addPosts({ id: 'a' }, { id: 'b' });

      expect(await page({ ...options(), offset: 2 })).toEqual({
        ids: [],
        totalItems: 2,
      });
    });
  });

  it('ranks the newest posts when there are too many', async () => {
    await addPosts(
      { id: 'old', hours: 3 },
      { id: 'new', hours: 1 },
      { id: 'middle', hours: 2 },
    );
    await reply('old');
    // A post counts once, however many topics it has.
    for (const name of ['one', 'two', 'three']) {
      const topic = await ds.getRepository(Topic).save({ name });
      await ds.query('INSERT INTO post_topics VALUES ($1, $2)', [
        'new',
        topic.id,
      ]);
    }

    expect((await ranked({ max: 2 })).sort()).toEqual(['middle', 'new']);
  });

  describe('polls', () => {
    it('are ranked among the posts, unless a language is asked for', async () => {
      await addPosts({ id: 'en', language: 'en', hours: 100 });
      polls = [poll('new', 1)];

      for (const weights of [undefined, DEFAULTS]) {
        expect((await page({ weights })).ids).toEqual(['poll:new', 'en']);
        expect((await page({ weights, language: 'en' })).ids).toEqual(['en']);
      }
    });

    it('that cannot be read do not hold up the posts', async () => {
      await addPosts({ id: 'a' });
      const failing = newService(async () => {
        throw new Error('no polls');
      });

      expect(await ranked({ from: failing })).toEqual(['a']);
    });
  });

  it('keeps the order of equal posts for an hour and of close ones for a day', async () => {
    const reads = [89, 55, 34, 21, 13, 8, 5, 3];
    await addPosts(...reads.map((count) => ({ id: `p${count}` })));

    const equal = await ranked();
    wait(HOUR / 2 - 1);
    expect(await ranked()).toEqual(equal);

    for (const count of reads) await read(`p${count}`, count);
    const { ids: close } = await page();
    wait(11 * HOUR);
    expect((await page()).ids).toEqual(close);
  });

  it('shows each author once per page while others are left', async () => {
    await addPosts(
      ...['a1', 'a2', 'a3'].map((id) => ({ id, sender_address: 'ak_a' })),
      { id: 'b', hours: 50 },
      { id: 'c', hours: 90 },
    );
    for (const [id, count] of [
      ['a1', 9],
      ['a2', 6],
      ['a3', 3],
    ] as const) {
      await reply(id, { count });
    }

    expect(await ranked({ limit: 2 })).toEqual(['a1', 'b']);
    expect(await ranked({ limit: 2, offset: 2 })).toEqual(['a2', 'c']);
    expect(await ranked({ limit: 2, offset: 4 })).toEqual(['a3']);
  });

  it('serves every post on exactly one page', async () => {
    // Further down than the first page looks for other authors.
    const byOneAuthor = Array.from({ length: 81 }, (_, id) => `a${id}`);
    await addPosts(
      ...byOneAuthor.map((id) => ({ id, sender_address: 'ak_a', hours: 1 })),
      { id: 'b', hours: 2_000 },
    );

    const served: string[] = [];
    for (let offset = 0; offset < 82; offset += 2) {
      served.push(...(await page({ limit: 2, offset })).ids);
    }

    expect(served.sort()).toEqual([...byOneAuthor, 'b'].sort());
  });

  it('serves whole posts and polls, whoever ranked them', async () => {
    await addPosts(
      { id: 'a', media: ['one.png'], hours: 1 },
      { id: 'b', language: 'de', hours: 2 },
    );
    polls = [poll('p', 3)];
    const posts = await ds
      .getRepository(Post)
      .find({ order: { created_at: 'DESC' } });

    for (const weights of [undefined, DEFAULTS]) {
      const { items } = await service.getPopularPostsPage(
        'all',
        10,
        0,
        undefined,
        weights,
      );
      expect(items).toHaveLength(3);
      expect(items).toEqual(expect.arrayContaining([...posts, ...polls]));
    }
  });

  it('leaves out a post hidden while its page is read', async () => {
    await addPosts({ id: 'a', hours: 1 }, { id: 'b', hours: 2 });
    polls = [poll('p', 3)];
    let hide = false;
    // Polls are read between the two reads of the posts.
    const from = newService(async () => {
      if (hide) await ds.getRepository(Post).update('a', { is_hidden: true });
      return polls;
    });
    expect((await page({ from })).ids.sort()).toEqual(['a', 'b', 'poll:p']);

    hide = true;

    expect((await page({ from })).ids.sort()).toEqual(['b', 'poll:p']);
  });

  describe('the stored ranking', () => {
    const discuss = (id: string) => reply(id, { count: 20 });

    beforeEach(async () => {
      await addPosts({ id: 'a' }, { id: 'b' });
      await reply('a', { count: 3 });
    });

    it('stays until the refresh, which shows within 15 seconds', async () => {
      expect((await page()).ids).toEqual(['a', 'b']);
      await discuss('b');
      wait(60_000);
      expect((await page()).ids).toEqual(['a', 'b']);

      await service.refreshPopularAll();
      wait(15_000);

      expect((await page()).ids).toEqual(['b', 'a']);
    });

    it('is made anew when no refresh came for half an hour', async () => {
      await page();
      await discuss('b');

      wait(30 * 60_000);

      expect((await page()).ids).toEqual(['b', 'a']);
    });

    it('is refreshed by one instance at a time, every ten minutes', async () => {
      const other = newService();
      await service.refreshPopularAll();
      await discuss('b');

      await other.refreshPopularAll();
      expect((await page()).ids).toEqual(['a', 'b']);

      wait(10 * 60_000);
      await other.refreshPopularAll();
      expect((await page()).ids).toEqual(['b', 'a']);
    });

    // The parent of a reply can be indexed after it.
    it.each<[string, Partial<Post>]>([
      ['hidden', { is_hidden: true }],
      ['found to be a reply', { post_id: 'b' }],
    ])('drops a post since %s, soon also from the count', async (_, change) => {
      await page();
      await ds.getRepository(Post).update('a', change);

      expect((await page()).ids).toEqual(['b']);
      wait(15_000);
      expect(await page()).toEqual({ ids: ['b'], totalItems: 1 });
    });

    it('ranked before edits were left out is served without them', async () => {
      await service.refreshPopularAll();
      await ds
        .getRepository(Post)
        .update('a', { media: [ARTICLE, 'article-edit:4_v3'] });

      expect(await page()).toEqual({ ids: ['b'], totalItems: 1 });
    });

    it('is read once for the requests of 15 seconds', async () => {
      await service.refreshPopularAll();
      const reads = () =>
        redisServer.commands.filter((name) => name === 'zrevrange').length;

      await Promise.all([page(), page({ offset: 1 })]);
      wait(14_999);
      await page();
      expect(reads()).toBe(1);

      wait(1);
      await page();
      expect(reads()).toBe(2);
    });

    it('is made once for requests that come together', async () => {
      await Promise.all([page(), page({ language: 'en' }), page()]);

      expect(
        redisServer.commands.filter((name) => name === 'exec'),
      ).toHaveLength(1);
    });

    it('is not awaited for more than 30 seconds', async () => {
      await service.refreshPopularAll();
      let release: () => void;
      redisServer.hold = new Promise((resolve) => (release = resolve));
      const stuck = page();
      redisServer.hold = undefined;

      wait(30_000);

      expect((await page()).ids).toEqual(['a', 'b']);
      release();
      expect((await stuck).ids).toEqual(['a', 'b']);
    });
  });

  it('keeps the newer ranking when a read it gave up on fails', async () => {
    await addPosts({ id: 'a' });
    await service.refreshPopularAll();
    let release: () => void;
    redisServer.hold = new Promise((resolve) => (release = resolve));
    const stuck = page();
    redisServer.hold = undefined;
    wait(30_000);
    await page();

    await ds.query('ALTER TABLE posts RENAME TO posts_gone');
    release();
    await expect(stuck).rejects.toThrow(/"posts"/);
    await ds.query('ALTER TABLE posts_gone RENAME TO posts');
    redisServer.commands = [];

    expect((await page()).ids).toEqual(['a']);
    expect(redisServer.commands).toEqual([]);
  });

  it('ranks the first posts as soon as they come', async () => {
    expect(await page()).toEqual({ ids: [], totalItems: 0 });

    await addPosts({ id: 'discussed', hours: 50 }, { id: 'newest', hours: 1 });
    await reply('discussed', { count: 9 });

    expect((await page()).ids).toEqual(['discussed', 'newest']);
  });

  it('recovers from a failed read with the next request', async () => {
    await addPosts({ id: 'a' });
    await service.refreshPopularAll();
    await ds.query('ALTER TABLE posts RENAME TO posts_gone');
    try {
      await expect(page()).rejects.toThrow(/"posts"/);
    } finally {
      await ds.query('ALTER TABLE posts_gone RENAME TO posts');
    }

    expect((await page()).ids).toEqual(['a']);
  });

  it('serves the newest posts even when they cannot be counted', async () => {
    await addPosts({ id: 'a' });
    redisServer.down = true;
    jest
      .spyOn(SelectQueryBuilder.prototype, 'getCount')
      .mockRejectedValueOnce(new Error('timeout'));

    expect(await page()).toEqual({ ids: ['a'], totalItems: 0 });
  });

  it('explains a page by the weights it was ranked with', async () => {
    await addPosts({ id: 'a' });
    const { items } = await service.getPopularPostsPage('all');

    expect(service.explain(items, { reads: 'high' })).toEqual([
      {
        id: 'a',
        tx: 'th_a',
        author: 'ak_a',
        personalized: true,
        appliedWeights: expect.objectContaining({ comments: 2.5, reads: 2.25 }),
      },
    ]);
    expect(service.explain(items)[0]).toMatchObject({
      personalized: false,
      appliedWeights: { comments: 2.5, reads: 1.5 },
    });
  });
});
