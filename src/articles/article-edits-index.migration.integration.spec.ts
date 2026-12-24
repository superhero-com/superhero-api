import 'dotenv/config';
import { PostArticleEditsIndex1798113600000 } from '@/migrations/1798113600000-PostArticleEditsIndex';
import { Post } from '@/social/entities/post.entity';
import { Topic } from '@/social/entities/topic.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { Token } from '@/tokens/entities/token.entity';
import { newestVersionIn } from './article-reference';

const d = process.env.DB_HOST ? describe : describe.skip;

d('PostArticleEditsIndex migration (integration)', () => {
  let db: IsolatedDb;

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Post, Topic, Token],
      migrations: [],
    });
    await db.dataSource.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  // Postgres only uses a partial index for the very condition it was built on.
  it('creates the index the edit lookup uses', async () => {
    const runner = db.dataSource.createQueryRunner();
    try {
      const plan = async () => {
        await runner.query('SET enable_seqscan = off');
        const rows: Record<string, string>[] = await runner.query(
          `EXPLAIN SELECT id FROM posts post WHERE ${newestVersionIn("SELECT 'x'")}`,
        );
        return rows.map((row) => row['QUERY PLAN']).join('\n');
      };
      const migration = new PostArticleEditsIndex1798113600000();

      await migration.down(runner);
      expect(await plan()).not.toContain('IDX_POSTS_ARTICLE_EDITS');
      await migration.up(runner);
      expect(await plan()).toContain('IDX_POSTS_ARTICLE_EDITS');
    } finally {
      await runner.release();
    }
  });
});
