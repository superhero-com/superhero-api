import 'dotenv/config';
import { Repository } from 'typeorm';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { Token } from '@/tokens/entities/token.entity';
import { Post } from '../entities/post.entity';
import { Topic } from '../entities/topic.entity';
import { CacheDailyPostAnalyticsService } from './cache-daily-post-analytics.service';

/**
 * Checks the cumulative totals against real Postgres day boundaries. Skipped
 * automatically when no DB host is set.
 */
const HAS_DB = !!process.env.DB_HOST;
const d = HAS_DB ? describe : describe.skip;

d(
  'CacheDailyPostAnalyticsService.getDateRangeAnalyticsLive (integration)',
  () => {
    let db: IsolatedDb;
    let posts: Repository<Post>;
    let service: CacheDailyPostAnalyticsService;

    const insertPost = (
      id: string,
      createdAt: Date,
      extra: Partial<Post> = {},
    ) =>
      posts.insert({
        id,
        post_id: null,
        tx_hash: `th_${id}`,
        tx_args: [],
        sender_address: 'ak_a',
        contract_address: 'ct_post',
        type: 'post_without_tip',
        content: id,
        total_comments: 0,
        created_at: createdAt,
        ...extra,
      });

    // Brute force: visible top-level posts before the next midnight.
    const countUpToEndOfDay = async (date: string, senderAddress?: string) => {
      const [row] = await posts.query(
        `SELECT COUNT(*)::int AS total
       FROM posts
       WHERE created_at < ($1::date + 1) AND is_hidden = false AND post_id IS NULL
         ${senderAddress ? 'AND sender_address = $2' : ''}`,
        senderAddress ? [date, senderAddress] : [date],
      );
      return row.total;
    };

    const range = () => [new Date(2025, 5, 10), new Date(2025, 5, 13)] as const;

    beforeAll(async () => {
      db = await createIsolatedDatabase({
        entities: [Post, Topic, Token],
        migrations: [],
      });
      await db.dataSource.synchronize();
      posts = db.dataSource.getRepository(Post);
      service = new CacheDailyPostAnalyticsService({} as any, posts);

      // Before the range.
      await insertPost('old1', new Date(2025, 5, 1, 10));
      await insertPost('old2', new Date(2025, 5, 9, 23, 59, 59, 999), {
        sender_address: 'ak_b',
      });
      await insertPost('old_hidden', new Date(2025, 5, 5), { is_hidden: true });
      await insertPost('old_comment', new Date(2025, 5, 8), {
        post_id: 'old1',
        sender_address: 'ak_b',
      });
      // 2025-06-10.
      await insertPost('p1', new Date(2025, 5, 10));
      await insertPost('p2', new Date(2025, 5, 10, 12), {
        sender_address: 'ak_b',
      });
      await insertPost('p3_hidden', new Date(2025, 5, 10, 13), {
        is_hidden: true,
      });
      await insertPost('c1', new Date(2025, 5, 10, 14), {
        post_id: 'p1',
        sender_address: 'ak_b',
      });
      // Last millisecond of the day: counted on its own day in both columns.
      await insertPost('p4', new Date(2025, 5, 10, 23, 59, 59, 999));
      // 2025-06-11: comments only. 2025-06-12: nothing.
      await insertPost('c2', new Date(2025, 5, 11, 9), { post_id: 'p2' });
      // 2025-06-13.
      await insertPost('p5', new Date(2025, 5, 13, 8), {
        sender_address: 'ak_b',
      });
      // After the range.
      await insertPost('p6', new Date(2025, 5, 14));
    }, 60_000);

    afterAll(async () => {
      if (db) await db.drop();
    }, 60_000);

    it('builds the series with running totals from before the range', async () => {
      const result = await service.getDateRangeAnalyticsLive(...range());

      expect(result).toEqual([
        {
          date: '2025-06-10',
          total_posts: 3,
          total_comments: 1,
          total_all: 4,
          total_unique_posters: 2,
          cumulative_total_posts: 5,
          avg_comments_per_post: 0,
        },
        {
          date: '2025-06-11',
          total_posts: 0,
          total_comments: 1,
          total_all: 1,
          total_unique_posters: 1,
          cumulative_total_posts: 5,
          avg_comments_per_post: 0,
        },
        {
          date: '2025-06-13',
          total_posts: 1,
          total_comments: 0,
          total_all: 1,
          total_unique_posters: 1,
          cumulative_total_posts: 6,
          avg_comments_per_post: 0,
        },
      ]);
    });

    it('scopes every figure to the sender', async () => {
      const result = await service.getDateRangeAnalyticsLive(
        ...range(),
        'ak_a',
      );

      expect(
        result.map((row) => [
          row.date,
          row.total_posts,
          row.total_comments,
          row.cumulative_total_posts,
        ]),
      ).toEqual([
        ['2025-06-10', 2, 0, 3],
        ['2025-06-11', 0, 1, 3],
      ]);
    });

    it.each([undefined, 'ak_a', 'ak_b'])(
      'matches a direct count up to the end of each day (sender %s)',
      async (senderAddress) => {
        const result = await service.getDateRangeAnalyticsLive(
          ...range(),
          senderAddress,
        );

        expect(result.length).toBeGreaterThan(0);
        for (const row of result) {
          expect(row.cumulative_total_posts).toBe(
            await countUpToEndOfDay(row.date, senderAddress),
          );
        }
      },
    );
  },
);
