import 'dotenv/config';
import { DataSource } from 'typeorm';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { ProfileAndPostMedia1792954800001 } from '@/migrations/1792954800001-ProfileAndPostMedia';
import { Articles1797840000000 } from '@/migrations/1797840000000-Articles';
import { ArticleCovers1797926400000 } from '@/migrations/1797926400000-ArticleCovers';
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

d('article covers migration (integration)', () => {
  const databases: IsolatedDb[] = [];
  const database = async ({ catalog = true } = {}) => {
    const db = await createIsolatedDatabase({
      ...options,
      migrations: [
        ...(catalog ? [ProfileAndPostMedia1792954800001] : []),
        Articles1797840000000,
        ArticleCovers1797926400000,
      ],
    });
    databases.push(db);
    return db.dataSource;
  };
  const WRITER = 'ak_writer';
  const SCOPE = 'ae_mainnet:ct_media';
  const PINNED = new Date('2026-01-01T00:00:00Z');
  const cid = (letter: string) => `bafy${letter.repeat(55)}`;
  const cover = (letter: string, file = 'image.webp') =>
    `https://api.superhero.com/profile-images/images/${cid(letter)}/${file}`;

  /** A catalog image uploaded two days ago, by default the writer's ready post image. */
  const image = (
    ds: DataSource,
    letter: string,
    asset: {
      address?: string;
      role?: string;
      ready?: boolean;
      queued?: boolean;
      deleted?: boolean;
      pinned?: boolean;
    } = {},
  ) =>
    ds.query(
      `INSERT INTO profile_media_assets (scope, cid, address, role, files, bytes, ready, created_at, last_linked_at, cleanup_requested_at, deleted_at)
       VALUES ($1, $2, $3, $4, '[]', 100, $5, now() - interval '2 days', $6, $7, $8)`,
      [
        SCOPE,
        cid(letter),
        asset.address ?? WRITER,
        asset.role ?? 'post',
        asset.ready ?? true,
        asset.pinned ? PINNED : null,
        asset.queued ? new Date() : null,
        asset.deleted ? new Date() : null,
      ],
    );
  const article = (
    ds: DataSource,
    id: string,
    url: string | null,
    status = 'published',
  ) =>
    ds.query(
      `INSERT INTO articles (id, author_address, title, body, excerpt, cover_url, status) VALUES ($1, $2, 't', 'b', 'e', $3, $4)`,
      [id, WRITER, url, status],
    );
  const references = (ds: DataSource) =>
    ds.query(
      'SELECT article_id, scope, cid FROM article_covers ORDER BY article_id',
    );
  const linkedAt = async (ds: DataSource) =>
    Object.fromEntries(
      (
        await ds.query('SELECT cid, last_linked_at FROM profile_media_assets')
      ).map((row: { cid: string; last_linked_at: Date | null }) => [
        row.cid,
        row.last_linked_at,
      ]),
    );

  afterAll(async () => {
    for (const db of databases) await db.drop();
  }, 60_000);

  it("records only the writer's own live post images saved before it", async () => {
    const ds = await database();
    await ds.runMigrations();
    await ds.undoLastMigration();
    await image(ds, 'a');
    await image(ds, 'b');
    await image(ds, 'c', { pinned: true });
    await image(ds, 'd', { address: 'ak_other' });
    await image(ds, 'e', { role: 'avatar' });
    await image(ds, 'f', { role: 'cover' });
    await image(ds, 'g', { ready: false });
    await image(ds, 'h', { queued: true });
    await image(ds, 'i', { deleted: true });
    for (const [id, url] of [
      ['image', cover('a')],
      ['thumb', cover('b', 'thumb.webp')],
      ['attached', cover('c')],
      ['other-wallet', cover('d')],
      ['avatar', cover('e')],
      ['profile-cover', cover('f')],
      ['pending', cover('g')],
      ['queued', cover('h')],
      ['deleted', cover('i')],
      ['unknown', cover('j')],
      ['other-host', `https://tracker.example/images/${cid('a')}/image.webp`],
      ['none', null],
    ])
      await article(ds, id, url);
    await ds.runMigrations();
    // A cover URL on another host still names a catalog image; keeping it is harmless.
    expect(await references(ds)).toEqual([
      { article_id: 'attached', scope: SCOPE, cid: cid('c') },
      { article_id: 'image', scope: SCOPE, cid: cid('a') },
      { article_id: 'other-host', scope: SCOPE, cid: cid('a') },
      { article_id: 'thumb', scope: SCOPE, cid: cid('b') },
    ]);
    expect((await linkedAt(ds))[cid('c')]).toEqual(PINNED);
    expect(
      await ds.query(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'article_covers' ORDER BY 1`,
      ),
    ).toEqual([
      { indexname: 'idx_article_covers_scope_cid' },
      { indexname: 'pk_article_covers' },
    ]);

    await ds.query(`DELETE FROM articles WHERE id = 'image'`);
    expect(await references(ds)).toHaveLength(3);

    await ds.undoLastMigration();
    expect(await ds.query(`SELECT to_regclass('article_covers') AS t`)).toEqual(
      [{ t: null }],
    );
    await ds.runMigrations();
    expect(await references(ds)).toHaveLength(3);
  }, 60_000);

  it('pins the covers in use when it reverts, so older cleanup keeps them', async () => {
    const ds = await database();
    await ds.runMigrations();
    for (const letter of ['a', 'b', 'c', 'd', 'x']) await image(ds, letter);
    await image(ds, 'e', { pinned: true });
    const save = async (id: string, letter: string, status?: string) => {
      await article(ds, id, cover(letter), status);
      await ds.query(
        'INSERT INTO article_covers (article_id, scope, cid) VALUES ($1, $2, $3)',
        [id, SCOPE, cid(letter)],
      );
    };
    await save('published', 'a');
    await save('draft', 'b', 'draft');
    await save('shared-1', 'c');
    await save('shared-2', 'c');
    await save('attached', 'e');
    // d was this article's cover before a; x was cropped and never saved.
    await save('replaced', 'a');

    await ds.undoLastMigration();
    // Cleanup before this migration, as it applies to post images.
    const eligible = async () =>
      (
        await ds.query(
          `SELECT cid FROM profile_media_assets
            WHERE ready AND deleted_at IS NULL AND cleanup_requested_at IS NULL
              AND last_linked_at IS NULL AND created_at < now() - interval '24 hours'
            ORDER BY cid`,
        )
      ).map((row: { cid: string }) => row.cid);
    expect(await eligible()).toEqual([cid('d'), cid('x')]);
    const pinned = await linkedAt(ds);
    expect(pinned[cid('e')]).toEqual(PINNED);

    // Applying and reverting again pins nothing more and moves no timestamp.
    await ds.runMigrations();
    await ds.undoLastMigration();
    expect(await eligible()).toEqual([cid('d'), cid('x')]);
    expect(await linkedAt(ds)).toEqual(pinned);
  }, 60_000);

  it('applies and reverts where there is no image catalog, after synchronize too', async () => {
    const ds = await database({ catalog: false });
    await ds.synchronize();
    await ds.runMigrations();
    expect(
      await ds.query('SELECT count(*)::int AS n FROM article_covers'),
    ).toEqual([{ n: 0 }]);
    expect(await drift(ds)).toEqual([]);
    await ds.undoLastMigration();
    expect(await ds.query(`SELECT to_regclass('article_covers') AS t`)).toEqual(
      [{ t: null }],
    );
  }, 60_000);
});
