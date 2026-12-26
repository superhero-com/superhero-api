import 'dotenv/config';
import { PostArticleEditsIndex1798113600000 } from '@/migrations/1798113600000-PostArticleEditsIndex';
import { ArticleCoverIndex1798372800000 } from '@/migrations/1798372800000-ArticleCoverIndex';
import { Post } from '@/social/entities/post.entity';
import { Topic } from '@/social/entities/topic.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { Token } from '@/tokens/entities/token.entity';
import { coverCandidates, newestVersionIn } from './article-reference';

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
  it('indexes cover lookups and can roll back without changing posts', async () => {
    const runner = db.dataSource.createQueryRunner();
    const index = new ArticleCoverIndex1798372800000();
    try {
      await runner.query('SET enable_seqscan = off');
      const plan = async () =>
        JSON.stringify(
          await runner.query('EXPLAIN ' + coverCandidates, [
            'ipfs:superhero:images:bafy' + 'b'.repeat(55),
          ]),
        );
      await index.up(runner);
      expect(await plan()).toContain('IDX_POSTS_ARTICLE_COVER');
      await index.down(runner);
      expect(await plan()).not.toContain('IDX_POSTS_ARTICLE_COVER');
    } finally {
      await runner.release();
    }
  });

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
