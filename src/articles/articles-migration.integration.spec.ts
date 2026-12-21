import 'dotenv/config';
import { DataSource } from 'typeorm';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { Articles1797840000000 } from '@/migrations/1797840000000-Articles';
import { ArticleAuth } from './entities/article-auth.entity';
import { Article } from './entities/article.entity';

const d = process.env.DB_HOST ? describe : describe.skip;

const options = {
  entities: [Article, ArticleAuth],
  migrations: [Articles1797840000000],
};

const schema = async (ds: DataSource) => ({
  tables: (
    await ds.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'article%' ORDER BY 1`,
    )
  ).map((row: { tablename: string }) => row.tablename),
  indexes: (
    await ds.query(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename LIKE 'article%' AND indexname NOT LIKE 'pk_%' AND indexname NOT LIKE 'PK_%'
        ORDER BY 1`,
    )
  ).map(
    (row: { indexname: string; indexdef: string }) =>
      `${row.indexname} ${row.indexdef.replace(/^.* USING btree /, '')}`,
  ),
  checks: (
    await ds.query(
      `SELECT conname FROM pg_constraint WHERE contype = 'c' AND conrelid = 'articles'::regclass`,
    )
  ).map((row: { conname: string }) => row.conname),
});

/** Statements `synchronize` would run to match the entities. */
const drift = async (ds: DataSource) =>
  (await ds.driver.createSchemaBuilder().log()).upQueries.map(
    (query) => query.query,
  );

d('articles migration (integration)', () => {
  const databases: IsolatedDb[] = [];
  const database = async () => {
    const db = await createIsolatedDatabase(options);
    databases.push(db);
    return db.dataSource;
  };

  afterAll(async () => {
    for (const db of databases) await db.drop();
  }, 60_000);

  it('applies to an empty database, reverts and applies again', async () => {
    const ds = await database();
    await ds.runMigrations();
    const applied = await schema(ds);
    expect(applied).toEqual({
      tables: ['article_auth', 'articles'],
      indexes: [
        'idx_article_auth_expires_at (expires_at)',
        'idx_articles_author_address_created_at (author_address, created_at)',
        'idx_articles_status_published_at_id (status, published_at, id)',
      ],
      checks: ['chk_articles_status'],
    });

    await ds.undoLastMigration();
    expect(
      await ds.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'article%'`,
      ),
    ).toEqual([]);

    await ds.runMigrations();
    expect(await schema(ds)).toEqual(applied);
  }, 60_000);

  it('matches the entities exactly', async () => {
    const ds = await database();
    await ds.runMigrations();
    expect(await drift(ds)).toEqual([]);
  }, 60_000);

  it('keeps the status check where development syncs the schema first', async () => {
    const ds = await database();
    await ds.synchronize();
    expect((await schema(ds)).checks).toEqual(['chk_articles_status']);
    // The migration skips what synchronize already made.
    await ds.runMigrations();
    expect(await drift(ds)).toEqual([]);
    await expect(
      ds.query(
        `INSERT INTO articles (id, author_address, title, body, excerpt, status) VALUES ('x', 'ak_x', 't', 'b', 'e', 'deleted')`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  }, 60_000);
});
