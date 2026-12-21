/**
 * The articles API over real HTTP and PostgreSQL, signed in with real wallet
 * signatures and parsed by the app's own body parsers. Every test signs in
 * fresh accounts, so tests share no rows and can run in any order.
 */
import 'dotenv/config';
import { ExecutionContext, ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { MemoryAccount } from '@aeternity/aepp-sdk';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { DataSource, SelectQueryBuilder } from 'typeorm';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { RateLimitGuard } from '@/api-core/guards/rate-limit.guard';
import { registerBodyParsers } from '@/body-parsers';
import { Articles1797840000000 } from '@/migrations/1797840000000-Articles';
import { ArticleCovers1797926400000 } from '@/migrations/1797926400000-ArticleCovers';
import { ProfileCache } from '@/profile/entities/profile-cache.entity';
import {
  PROFILE_MEDIA_CONFIG,
  type ProfileMediaConfig,
} from '@/profile-media/profile-media.config';
import { ARTICLE_JSON_LIMIT } from './articles-body-parser';
import { ArticleAuthService } from './article-auth.service';
import { ARTICLES_CONFIG, articlesConfig } from './articles.config';
import {
  ARTICLE_BODY_MAX_BYTES,
  articleSignInMessage,
} from './articles.constants';
import { ArticlesController } from './articles.controller';
import { ArticlesService } from './articles.service';
import { ArticleAuth } from './entities/article-auth.entity';
import { Article } from './entities/article.entity';

const d = process.env.DB_HOST ? describe : describe.skip;

const WEB = 'https://superhero.com';
const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
const MEDIA_CONTRACT = 'ct_media';
const SCOPE = `ae_mainnet:${MEDIA_CONTRACT}`;
const coverOf = (cid: string, file = 'image.webp') =>
  `https://api.superhero.com/profile-images/images/${cid}/${file}`;
const newCid = () =>
  `bafy${Array.from(randomBytes(55), (byte) => 'abcdefghijklmnopqrstuvwxyz234567'[byte % 32]).join('')}`;

d('articles API (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let app: NestExpressApplication;
  let limiter: RateLimitGuard | null = null;
  let postNumber = 1000;
  // One object, as in the app: profile media's startup checks switch it off.
  const media = { enabled: true, scope: SCOPE } as ProfileMediaConfig;

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Article, ArticleAuth, ProfileCache],
      migrations: [Articles1797840000000, ArticleCovers1797926400000],
      seedSql: [
        // Minimal copies of base-schema tables the articles API reads.
        `CREATE TABLE profile_cache (address varchar PRIMARY KEY, fullname varchar, bio text, avatarurl text, username varchar, x_username varchar, chain_name varchar, public_name varchar, chain_expires_at bigint, last_seen_micro_time bigint, created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now())`,
        `CREATE TABLE posts (id varchar PRIMARY KEY, sender_address varchar NOT NULL, content varchar NOT NULL)`,
        `CREATE TABLE profile_media_assets (scope text NOT NULL, cid varchar(100) NOT NULL, address varchar(100) NOT NULL, role text NOT NULL, ready boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), last_linked_at timestamptz, cleanup_requested_at timestamptz, deleted_at timestamptz, PRIMARY KEY (scope, cid))`,
      ],
    });
    ds = db.dataSource;
    await ds.runMigrations();

    const moduleRef = await Test.createTestingModule({
      controllers: [ArticlesController],
      providers: [
        ArticleAuthService,
        ArticlesService,
        {
          provide: ARTICLES_CONFIG,
          useValue: articlesConfig({ AE_NETWORK_ID: 'ae_mainnet' }),
        },
        { provide: PROFILE_MEDIA_CONFIG, useValue: media },
        {
          provide: getRepositoryToken(Article),
          useValue: ds.getRepository(Article),
        },
        {
          provide: getRepositoryToken(ArticleAuth),
          useValue: ds.getRepository(ArticleAuth),
        },
        {
          provide: getRepositoryToken(ProfileCache),
          useValue: ds.getRepository(ProfileCache),
        },
      ],
    })
      // Every request comes from one IP, so the per-IP limiter only runs in
      // the test that switches it on.
      .overrideGuard(RateLimitGuard)
      .useValue({
        canActivate: (context: ExecutionContext) =>
          !limiter || limiter.canActivate(context),
      })
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({
      rawBody: true,
      bodyParser: false,
      logger: false,
    });
    app.setGlobalPrefix('api');
    // As in main.ts, which adds its own Vary entry.
    app.enableCors({ origin: [WEB] });
    registerBodyParsers(app);
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop();
  }, 60_000);

  afterEach(() => {
    limiter = null;
  });

  const api = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: token });

  const challenge = async (account: MemoryAccount) =>
    (
      await api()
        .post('/api/articles/auth/challenge')
        .set('Origin', WEB)
        .send({ address: account.address })
        .expect(200)
    ).body as { id: string; message: string; expiresAt: number };

  const sign = async (account: MemoryAccount, message: string) =>
    Buffer.from(await account.signMessage(message)).toString('hex');

  const verify = (id: string, signature: string) =>
    api().post('/api/articles/auth/verify').send({ id, signature });

  const signIn = async (account = MemoryAccount.generate()) => {
    const issued = await challenge(account);
    const session = await verify(
      issued.id,
      await sign(account, issued.message),
    ).expect(200);
    return { account, token: `Bearer ${session.body.token}` };
  };

  const create = (token: string, body: Record<string, unknown> = {}) =>
    api()
      .post('/api/articles')
      .set(bearer(token))
      .send({ title: 'An article', body: 'Some text', ...body });

  const edit = (token: string, id: string, body: Record<string, unknown>) =>
    api().patch(`/api/articles/${id}`).set(bearer(token)).send(body);

  const published = async (token: string) =>
    (await create(token, { status: 'published' }).expect(201)).body
      .id as string;

  const row = (id: string) =>
    ds.getRepository(Article).findOneOrFail({ where: { id } });

  const articleCount = (author: string) =>
    ds.getRepository(Article).count({ where: { author_address: author } });

  /** Stores a catalog image, as profile media does once an upload is ready. */
  const upload = async (
    address: string,
    image: {
      scope?: string;
      role?: string;
      ready?: boolean;
      cleanup?: boolean;
      deleted?: boolean;
    } = {},
  ) => {
    const cid = newCid();
    await ds.query(
      `INSERT INTO profile_media_assets (scope, cid, address, role, ready, cleanup_requested_at, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        image.scope ?? SCOPE,
        cid,
        address,
        image.role ?? 'post',
        image.ready ?? true,
        image.cleanup ? new Date() : null,
        image.deleted ? new Date() : null,
      ],
    );
    return cid;
  };

  const coverReference = async (id: string) =>
    (
      (await ds.query(
        'SELECT scope, cid, created_at FROM article_covers WHERE article_id = $1',
        [id],
      )) as { scope: string; cid: string; created_at: Date }[]
    )[0] ?? null;

  /** Stores an indexed post, as the social indexer would. */
  const indexPost = async (
    sender: string,
    content: string,
    id = `${(postNumber += 1)}_v3`,
  ) => {
    await ds.query(
      'INSERT INTO posts (id, sender_address, content) VALUES ($1, $2, $3)',
      [id, sender, content],
    );
    return id;
  };

  const shareText = (id: string, origin = WEB) =>
    `An article\n\n${origin}/articles/${id}`;

  /**
   * Runs `work` while a separate transaction holds a row lock: the article's,
   * or the one `lock` takes for `key`.
   */
  const withRowLocked = async <T>(
    key: string,
    work: (holder: { query: (sql: string) => Promise<unknown> }) => Promise<T>,
    lock = 'SELECT id FROM articles WHERE id = $1 FOR UPDATE',
  ): Promise<T> => {
    const holder = ds.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    try {
      await holder.query(lock, [key]);
      return await work({ query: (sql) => holder.query(sql, [key]) });
    } finally {
      if (holder.isTransactionActive) await holder.commitTransaction();
      await holder.release();
    }
  };

  const waitForLockWaiters = async (count: number) => {
    for (let i = 0; i < 400; i += 1) {
      const [{ waiting }] = await ds.query(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (waiting >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`${count} requests never waited for the row lock`);
  };

  /** Starts a request now; supertest only sends one once it is awaited. */
  const start = (test: request.Test) =>
    new Promise<request.Response>((resolve, reject) =>
      test.end((error, res) => (error ? reject(error) : resolve(res))),
    );

  describe('sign-in', () => {
    it('keeps the per-IP limiter on every write route', () => {
      for (const method of [
        'challenge',
        'verify',
        'create',
        'update',
        'remove',
      ] as const) {
        const guards =
          Reflect.getMetadata(
            '__guards__',
            ArticlesController.prototype[method],
          ) || [];
        expect(guards).toContain(RateLimitGuard);
      }
    });

    it('answers 429 once one IP passes the per-route limit', async () => {
      limiter = new RateLimitGuard();
      const address = MemoryAccount.generate().address;
      for (let i = 0; i < 10; i += 1)
        await api()
          .post('/api/articles/auth/challenge')
          .send({ address })
          .expect(200);
      await api()
        .post('/api/articles/auth/challenge')
        .send({ address })
        .expect(429);
    });

    it('builds the message the wallet signs', async () => {
      const account = MemoryAccount.generate();
      const issued = await challenge(account);
      expect(issued.message).toBe(
        articleSignInMessage(WEB, account.address, issued.id, issued.expiresAt),
      );
    });

    it('refuses a challenge for another site or an invalid address', async () => {
      await api()
        .post('/api/articles/auth/challenge')
        .set('Origin', 'https://evil.example')
        .send({ address: MemoryAccount.generate().address })
        .expect(403);
      await api()
        .post('/api/articles/auth/challenge')
        .send({ address: 'ak_nope' })
        .expect(400);
    });

    it('lets the owner sign in however many challenges others request', async () => {
      const owner = MemoryAccount.generate();
      const othersRequest = async () => {
        for (let i = 0; i < 20; i += 1) await challenge(owner);
      };
      await othersRequest();
      const issued = await challenge(owner);
      await othersRequest();
      await verify(issued.id, await sign(owner, issued.message)).expect(200);
    });

    it('spends a challenge on any attempt, so it cannot be replayed', async () => {
      const owner = MemoryAccount.generate();
      const issued = await challenge(owner);
      const wrong = await sign(MemoryAccount.generate(), issued.message);
      await verify(issued.id, wrong).expect(401);
      await verify(issued.id, await sign(owner, issued.message)).expect(401);

      const used = await challenge(owner);
      const signature = await sign(owner, used.message);
      await verify(used.id, signature).expect(200);
      await verify(used.id, signature).expect(401);
    });

    it('refuses an expired challenge', async () => {
      const owner = MemoryAccount.generate();
      const issued = await challenge(owner);
      await ds.query(
        `UPDATE article_auth SET expires_at = now() - interval '1 second' WHERE id = $1`,
        [issued.id],
      );
      await verify(issued.id, await sign(owner, issued.message)).expect(401);
    });

    it('refuses a missing, unknown, expired or logged-out session', async () => {
      await create('').expect(401);
      await create(`Bearer ${'0'.repeat(64)}`).expect(401);

      const expired = await signIn();
      await ds.query(
        `UPDATE article_auth SET expires_at = now() - interval '1 second'
          WHERE kind = 'session' AND address = $1`,
        [expired.account.address],
      );
      await create(expired.token).expect(401);

      const loggedOut = await signIn();
      await create(loggedOut.token).expect(201);
      await api()
        .post('/api/articles/auth/logout')
        .set(bearer(loggedOut.token))
        .expect(204);
      await create(loggedOut.token).expect(401);
    });

    it('prunes expired challenges and sessions and keeps live ones', async () => {
      const live = await signIn();
      const stale = MemoryAccount.generate();
      await challenge(stale);
      await ds.query(
        `UPDATE article_auth SET expires_at = now() - interval '1 second' WHERE address = $1`,
        [stale.address],
      );
      await app.get(ArticleAuthService).pruneExpired();
      const addresses = (
        await ds.query('SELECT DISTINCT address FROM article_auth')
      ).map((item: { address: string }) => item.address);
      expect(addresses).toContain(live.account.address);
      expect(addresses).not.toContain(stale.address);
    });
  });

  describe('writing', () => {
    it('creates, reads, edits and deletes an article', async () => {
      const { account, token } = await signIn();
      await ds.query(
        `INSERT INTO profile_cache (address, public_name) VALUES ($1, 'writer.chain')`,
        [account.address],
      );
      const draft = await create(token, {
        title: '  First   article ',
        body: '# Hello\n\nA first paragraph with a [link](https://superhero.com).\n\nMore.',
      }).expect(201);
      expect(draft.body.id).toMatch(/^first-article-[a-z0-9_-]{8}$/);
      expect(draft.body).toMatchObject({
        title: 'First article',
        status: 'draft',
        author_address: account.address,
        author_name: 'writer.chain',
        excerpt: 'A first paragraph with a link.',
        reading_minutes: 1,
        cover_url: null,
        post_id: null,
        language: null,
      });

      const id = draft.body.id;
      await edit(token, id, { title: 'Renamed' }).expect(200);
      const read = await api()
        .get(`/api/articles/${id}`)
        .set(bearer(token))
        .expect(200);
      expect(read.body).toMatchObject({
        title: 'Renamed',
        body: draft.body.body,
      });

      await api().delete(`/api/articles/${id}`).set(bearer(token)).expect(204);
      await api().get(`/api/articles/${id}`).set(bearer(token)).expect(404);
    });

    it('takes a full-size article full of characters JSON escapes', async () => {
      const { token } = await signIn();
      const long = '"\n'.repeat(ARTICLE_BODY_MAX_BYTES / 2);
      const saved = await create(token, { body: long }).expect(201);
      expect(saved.body.body).toHaveLength(ARTICLE_BODY_MAX_BYTES);
      await create(token, {
        body: 'é'.repeat(ARTICLE_BODY_MAX_BYTES / 2 + 1),
      }).expect(400);
      await create(token, { body: 'x'.repeat(ARTICLE_JSON_LIMIT) }).expect(413);
    });

    it('keeps the default body limit on sign-in', async () => {
      await api()
        .post('/api/articles/auth/challenge')
        .send({ address: 'x'.repeat(110_000) })
        .expect(413);
    });

    it('saves an empty draft but publishes nothing empty', async () => {
      const { token } = await signIn();
      const empty = await create(token, { body: '' }).expect(201);
      await edit(token, empty.body.id, { status: 'published' }).expect(400);
      expect((await row(empty.body.id)).status).toBe('draft');

      const draft = await create(token, { body: 'Ready' }).expect(201);
      const live = await edit(token, draft.body.id, {
        status: 'published',
      }).expect(200);
      expect(live.body).toMatchObject({ status: 'published', body: 'Ready' });
    });

    it('refuses invalid new articles without storing anything', async () => {
      const { account, token } = await signIn();
      const post = (body: Record<string, unknown>) =>
        api().post('/api/articles').set(bearer(token)).send(body);
      for (const body of [
        { body: 'No title' },
        { title: 'No body' },
        { title: null, body: 'x' },
        { title: 'x', body: null },
        { title: 'x', body: 'x', status: null },
        { title: 'x', body: 'x', status: 'hidden' },
        { title: 'x', body: 'x', post_id: '1_v3' },
        { title: 'x', body: 'x', author_address: account.address },
        { title: '   ', body: 'x' },
        { title: 'x'.repeat(121), body: 'x' },
        { title: 'x', body: '  ', status: 'published' },
        { title: 'x', body: 'x', language: 'English' },
        { title: 'x', body: 'x', cover_url: 'https://tracker.example/a.webp' },
      ])
        await post(body).expect(400);
      expect(await articleCount(account.address)).toBe(0);

      await post({
        title: 'x',
        body: 'x',
        cover_url: null,
        language: null,
      }).expect(201);
    });

    it('refuses invalid edits and leaves the article unchanged', async () => {
      const { account, token } = await signIn();
      const cover = coverOf(await upload(account.address));
      const id = (
        await create(token, { cover_url: cover, language: 'en' }).expect(201)
      ).body.id;
      const before = await row(id);
      for (const body of [
        { title: null },
        { title: '  ' },
        { body: null },
        { status: null },
        { status: 'hidden' },
        { post_id: null },
        { post_id: 'abc' },
        { title: 'Changed', cover_url: 'http://api.superhero.com/a.webp' },
        { body: 'Changed', language: 'English' },
      ])
        await edit(token, id, body).expect(400);
      expect(await row(id)).toEqual(before);

      const cleared = await edit(token, id, {
        cover_url: null,
        language: null,
      }).expect(200);
      expect(cleared.body).toMatchObject({ cover_url: null, language: null });
    });

    it('updates the excerpt and reading time only from a new body', async () => {
      const { token } = await signIn();
      const id = (await create(token, { body: 'Old words' }).expect(201)).body
        .id;
      await ds.query(
        `UPDATE articles SET excerpt = 'kept', reading_minutes = 7 WHERE id = $1`,
        [id],
      );
      await edit(token, id, { title: 'Retitled' }).expect(200);
      expect(await row(id)).toMatchObject({
        excerpt: 'kept',
        reading_minutes: 7,
      });
      await edit(token, id, { body: 'New words' }).expect(200);
      expect(await row(id)).toMatchObject({
        excerpt: 'New words',
        reading_minutes: 1,
      });
    });
  });

  describe('covers', () => {
    it.each(['image.webp', 'thumb.webp'])(
      "accepts the writer's own post image as %s",
      async (file) => {
        const { account, token } = await signIn();
        const cover = coverOf(await upload(account.address), file);
        const res = await create(token, { cover_url: cover }).expect(201);
        expect(res.body.cover_url).toBe(cover);
      },
    );

    it.each([
      `http://api.superhero.com/profile-images/images/${CID}/image.webp`,
      `https://api.superhero.com.evil.example/profile-images/images/${CID}/image.webp`,
      `https://superhero.stream/profile-images/images/${CID}/image.webp`,
      `https://api.superhero.com/profile-images/other/${CID}/image.webp`,
      `https://api.superhero.com/profile-images/images/${CID}/manifest.json`,
      `https://api.superhero.com/profile-images/images/${CID}/image.webp/x`,
      `https://api.superhero.com/profile-images/images/${CID}/image.webp?x=1`,
      `https://api.superhero.com/profile-images/images/${CID}/image.webp#x`,
      `https://api.superhero.com/profile-images/images/${CID}/../image.webp`,
      'https://api.superhero.com/profile-images/images/bafynotacid/image.webp',
      'not a url',
    ])('refuses the cover %s', async (cover) => {
      const { token } = await signIn();
      await create(token, { cover_url: cover }).expect(400);
    });

    it("refuses an image that is not the writer's ready post image", async () => {
      const { account, token } = await signIn();
      const other = MemoryAccount.generate().address;
      const id = (await create(token).expect(201)).body.id;
      for (const cid of [
        newCid(),
        await upload(other),
        await upload(account.address, { role: 'avatar' }),
        await upload(account.address, { ready: false }),
        await upload(account.address, { cleanup: true }),
        await upload(account.address, { deleted: true }),
        await upload(account.address, { scope: 'ae_uat:ct_media' }),
      ]) {
        const created = await create(token, { cover_url: coverOf(cid) });
        expect(created.status).toBe(400);
        expect(created.body).toMatchObject({ error: 'cover_unavailable' });
        const edited = await edit(token, id, { cover_url: coverOf(cid) });
        expect(edited.status).toBe(400);
        expect(edited.body).toMatchObject({ error: 'cover_unavailable' });
      }
      expect(await articleCount(account.address)).toBe(1);
      expect(await coverReference(id)).toBeNull();
    });

    it('keeps one reference per article, moved, released and deleted with it', async () => {
      const { account, token } = await signIn();
      const [first, second] = [
        await upload(account.address),
        await upload(account.address),
      ];
      const id = (
        await create(token, { cover_url: coverOf(first) }).expect(201)
      ).body.id;
      const kept = await coverReference(id);
      expect(kept).toMatchObject({ scope: SCOPE, cid: first });

      // The same image again, even as its thumbnail, is not checked or re-kept.
      await edit(token, id, { cover_url: coverOf(first, 'thumb.webp') }).expect(
        200,
      );
      expect(await coverReference(id)).toEqual(kept);

      await edit(token, id, { cover_url: coverOf(second) }).expect(200);
      expect(await coverReference(id)).toMatchObject({ cid: second });
      await edit(token, id, { cover_url: null }).expect(200);
      expect(await coverReference(id)).toBeNull();
      await edit(token, id, { cover_url: coverOf(first) }).expect(200);
      expect(await coverReference(id)).toMatchObject({ cid: first });

      await api().delete(`/api/articles/${id}`).set(bearer(token)).expect(204);
      expect(await coverReference(id)).toBeNull();
    });

    it('lets articles share a cover, each with its own reference', async () => {
      const { account, token } = await signIn();
      const cover = coverOf(await upload(account.address));
      const ids = [
        (await create(token, { cover_url: cover }).expect(201)).body.id,
        (await create(token, { cover_url: cover }).expect(201)).body.id,
      ];
      await api()
        .delete(`/api/articles/${ids[0]}`)
        .set(bearer(token))
        .expect(204);
      expect(await coverReference(ids[1])).toMatchObject({
        cid: cover.split('/')[5],
      });
    });

    it('keeps saving an article whose saved cover is no longer in the catalog', async () => {
      const { account, token } = await signIn();
      const cid = await upload(account.address);
      const id = (await create(token, { cover_url: coverOf(cid) }).expect(201))
        .body.id;
      await ds.query(
        'UPDATE profile_media_assets SET deleted_at = now() WHERE cid = $1',
        [cid],
      );
      // The editor sends the cover with every save.
      await edit(token, id, {
        title: 'Still saves',
        cover_url: coverOf(cid),
      }).expect(200);
    });

    it('follows the deployment, and takes no new cover with profile media off', async () => {
      const service = (config: Partial<ProfileMediaConfig>) =>
        new ArticlesService(
          ds.getRepository(Article),
          ds.getRepository(ProfileCache),
          articlesConfig({ AE_NETWORK_ID: 'ae_uat' }),
          config as ProfileMediaConfig,
        );
      const author = MemoryAccount.generate().address;
      const testnet = service({ enabled: true, scope: 'ae_uat:ct_media' });
      const cid = await upload(author, { scope: 'ae_uat:ct_media' });
      const cover = `https://superhero.stream/profile-images/images/${cid}/image.webp`;
      const saved = await testnet.create(author, {
        title: 'Testnet',
        body: 'x',
        cover_url: cover,
      });
      expect(saved.cover_url).toBe(cover);
      await expect(
        testnet.create(author, {
          title: 'x',
          body: 'x',
          cover_url: coverOf(cid),
        }),
      ).rejects.toThrow('Covers must be uploaded to Superhero.');

      // As profile media's config reads with PROFILE_MEDIA_ENABLED unset.
      const off = service({ enabled: false });
      await expect(
        off.create(author, { title: 'x', body: 'x', cover_url: cover }),
      ).rejects.toMatchObject({
        response: { error: 'cover_unavailable' },
      });
      expect(
        (await off.create(author, { title: 'No cover', body: 'x' })).cover_url,
      ).toBeNull();
    });

    it('answers a retryable 503 to a new cover while profile media is switched off', async () => {
      const { account, token } = await signIn();
      const [saved, next] = [
        await upload(account.address),
        await upload(account.address),
      ];
      const id = (
        await create(token, { cover_url: coverOf(saved) }).expect(201)
      ).body.id;
      media.enabled = false;
      try {
        const refused = await create(token, { cover_url: coverOf(next) });
        expect(refused.status).toBe(503);
        expect(refused.body.error).not.toBe('cover_unavailable');
        await edit(token, id, { cover_url: coverOf(next) }).expect(503);
        await create(token, { title: 'No cover' }).expect(201);
        await edit(token, id, {
          title: 'Same cover',
          cover_url: coverOf(saved),
        }).expect(200);
        await edit(token, id, { cover_url: null }).expect(200);
      } finally {
        media.enabled = true;
      }
      expect(await coverReference(id)).toBeNull();
      await edit(token, id, { cover_url: coverOf(next) }).expect(200);
      expect(await coverReference(id)).toMatchObject({ cid: next });
    });
  });

  describe('visibility', () => {
    it('keeps drafts private, even from writes', async () => {
      const writer = await signIn();
      const other = await signIn();
      const id = (await create(writer.token).expect(201)).body.id;
      await api().get(`/api/articles/${id}`).expect(404);
      await api()
        .get(`/api/articles/${id}`)
        .set(bearer(other.token))
        .expect(404);
      await api()
        .get(`/api/articles/${id}`)
        .set(bearer(writer.token))
        .expect(200);
      await edit(other.token, id, { title: 'Taken' }).expect(404);
      await api()
        .delete(`/api/articles/${id}`)
        .set(bearer(other.token))
        .expect(404);
      const list = await api()
        .get('/api/articles')
        .query({ author: writer.account.address })
        .expect(200);
      expect(list.body.items).toEqual([]);
    });

    it('lets only the writer change a published article', async () => {
      const writer = await signIn();
      const other = await signIn();
      const id = await published(writer.token);
      await api().get(`/api/articles/${id}`).expect(200);
      await edit(other.token, id, { title: 'Taken' }).expect(403);
      await api()
        .delete(`/api/articles/${id}`)
        .set(bearer(other.token))
        .expect(403);
      expect((await row(id)).title).toBe('An article');
    });

    it('hides a moderated article from readers and stops its writer editing it', async () => {
      const writer = await signIn();
      const id = await published(writer.token);
      await ds.query(`UPDATE articles SET status = 'hidden' WHERE id = $1`, [
        id,
      ]);
      await api().get(`/api/articles/${id}`).expect(404);
      const own = await api()
        .get(`/api/articles/${id}`)
        .set(bearer(writer.token))
        .expect(200);
      expect(own.body.status).toBe('hidden');
      await edit(writer.token, id, { status: 'published' }).expect(403);
      const list = await api()
        .get('/api/articles')
        .query({ author: writer.account.address })
        .expect(200);
      expect(list.body.items).toEqual([]);
    });
  });

  describe('concurrent writes', () => {
    it('keeps a moderation hide that lands during an edit', async () => {
      const { token } = await signIn();
      const id = await published(token);
      // Returned in an array: returning the promise itself would await the
      // edit while its lock is still held.
      const [res] = await withRowLocked(id, async (moderation) => {
        await moderation.query(
          `UPDATE articles SET status = 'hidden' WHERE id = $1`,
        );
        const pending = start(edit(token, id, { title: 'Edited' }));
        await waitForLockWaiters(1);
        return [pending];
      });
      expect((await res).status).toBe(403);
      expect(await row(id)).toMatchObject({
        status: 'hidden',
        title: 'An article',
      });
    });

    it('keeps both a body edit and a metadata edit made at once', async () => {
      const { account, token } = await signIn();
      const id = await published(token);
      const image = coverOf(await upload(account.address));
      const [body, cover] = await withRowLocked(id, async () => {
        const pending = [
          start(edit(token, id, { body: 'New body' })),
          start(edit(token, id, { cover_url: image })),
        ];
        await waitForLockWaiters(2);
        return pending;
      });
      expect((await body).status).toBe(200);
      expect((await cover).status).toBe(200);
      expect(await row(id)).toMatchObject({
        body: 'New body',
        cover_url: image,
      });
    });

    it('refuses a new cover that cleanup queued while the save waited for it', async () => {
      const { account, token } = await signIn();
      const [first, second] = [
        await upload(account.address),
        await upload(account.address),
      ];
      const id = (
        await create(token, { cover_url: coverOf(first) }).expect(201)
      ).body.id;
      const kept = await coverReference(id);
      // Image cleanup locks the image, then queues it. Without its share lock,
      // the save would not wait here and would keep an image being deleted.
      const [res] = await withRowLocked(
        second,
        async (cleanup) => {
          const pending = start(
            edit(token, id, { title: 'Edited', cover_url: coverOf(second) }),
          );
          await waitForLockWaiters(1);
          await cleanup.query(
            'UPDATE profile_media_assets SET ready = false, cleanup_requested_at = now() WHERE cid = $1',
          );
          return [pending];
        },
        'SELECT cid FROM profile_media_assets WHERE cid = $1 FOR UPDATE',
      );
      const refused = await res;
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({ error: 'cover_unavailable' });
      expect(await row(id)).toMatchObject({
        title: 'An article',
        cover_url: coverOf(first),
      });
      expect(await coverReference(id)).toEqual(kept);
    });

    it('links only one of two different sharing posts sent at once', async () => {
      const { account, token } = await signIn();
      const id = await published(token);
      const posts = [
        await indexPost(account.address, shareText(id)),
        await indexPost(account.address, shareText(id)),
      ];
      const responses = await Promise.all(
        await withRowLocked(id, async () => {
          const pending = posts.map((post) =>
            start(edit(token, id, { post_id: post })),
          );
          await waitForLockWaiters(2);
          return pending;
        }),
      );
      expect(responses.map((res) => res.status).sort()).toEqual([200, 400]);
      const winner = posts[responses.findIndex((res) => res.status === 200)];
      expect((await row(id)).post_id).toBe(winner);
    });

    it('answers 404 to an edit that waited on a deletion', async () => {
      const { token } = await signIn();
      const id = await published(token);
      const [res] = await withRowLocked(id, async (holder) => {
        const pending = start(edit(token, id, { title: 'Too late' }));
        await waitForLockWaiters(1);
        await holder.query('DELETE FROM articles WHERE id = $1');
        return [pending];
      });
      expect((await res).status).toBe(404);
      await edit(token, id, { title: 'Still gone' }).expect(404);
    });

    it('keeps the first publication time', async () => {
      const { token } = await signIn();
      const id = await published(token);
      const first = (await row(id)).published_at;
      await edit(token, id, { status: 'published' }).expect(200);
      await edit(token, id, { status: 'draft' }).expect(200);
      const again = await edit(token, id, { status: 'published' }).expect(200);
      expect((await row(id)).published_at).toEqual(first);
      expect(again.body.published_at).toBe(first.toISOString());
    });
  });

  describe('sharing post', () => {
    it("links the writer's own indexed post, and the same post again", async () => {
      const { account, token } = await signIn();
      const id = await published(token);
      const post = await indexPost(account.address, `${shareText(id)}.`);
      const linked = await edit(token, id, { post_id: post }).expect(200);
      expect(linked.body.post_id).toBe(post);
      await edit(token, id, { post_id: post }).expect(200);

      const another = await indexPost(account.address, shareText(id));
      await edit(token, id, { post_id: another }).expect(400);
      expect((await row(id)).post_id).toBe(post);
    });

    it('accepts the www alias the production site is served from', async () => {
      const { account, token } = await signIn();
      const id = await published(token);
      const post = await indexPost(
        account.address,
        shareText(id, 'https://www.superhero.com'),
      );
      await edit(token, id, { post_id: post }).expect(200);
    });

    it('answers a retryable 409 until the post is indexed', async () => {
      const { account, token } = await signIn();
      const id = await published(token);
      const res = await edit(token, id, { post_id: '987654_v3' }).expect(409);
      expect(res.body).toMatchObject({
        error: 'post_not_indexed',
        retryAfter: expect.any(Number),
      });
      expect((await row(id)).post_id).toBeNull();

      await indexPost(account.address, shareText(id), '987654_v3');
      await edit(token, id, { post_id: '987654_v3' }).expect(200);
    });

    it('refuses posts that do not share this article from its writer', async () => {
      const { account, token } = await signIn();
      const id = await published(token);
      const someoneElse = MemoryAccount.generate().address;
      for (const post of [
        await indexPost(someoneElse, shareText(id)),
        await indexPost(account.address, 'No link here'),
        await indexPost(account.address, shareText(`${id}x`)),
        await indexPost(account.address, `${shareText(id)}?ref=1`),
        await indexPost(account.address, shareText(id, 'https://evil.example')),
      ])
        await edit(token, id, { post_id: post }).expect(400);
      expect((await row(id)).post_id).toBeNull();
    });

    it('links no post to a draft', async () => {
      const { account, token } = await signIn();
      const id = (await create(token).expect(201)).body.id;
      const post = await indexPost(account.address, shareText(id));
      await edit(token, id, { post_id: post }).expect(400);
      await edit(token, id, { status: 'published', post_id: post }).expect(200);
    });
  });

  describe('listing', () => {
    const listed = (query: Record<string, unknown>) =>
      api().get('/api/articles').query(query);

    it('pages through articles published at the same moment', async () => {
      const { account, token } = await signIn();
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) ids.push(await published(token));
      await ds.query(
        `UPDATE articles SET published_at = '2026-12-01T10:00:00.123Z' WHERE author_address = $1`,
        [account.address],
      );
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await listed({
          author: account.address,
          limit: 2,
          ...(cursor ? { cursor } : {}),
        }).expect(200);
        seen.push(...page.body.items.map((item) => item.id));
        cursor = page.body.next_cursor ?? undefined;
      } while (cursor);
      expect(seen).toEqual([...ids].sort().reverse());
    });

    it("lists one author's published articles, newest first, without bodies", async () => {
      const writer = await signIn();
      const other = await signIn();
      const older = await published(writer.token);
      const newer = await published(writer.token);
      await create(writer.token).expect(201);
      await published(other.token);

      const getMany = jest.spyOn(SelectQueryBuilder.prototype, 'getMany');
      const page = await listed({ author: writer.account.address }).expect(200);
      const sql = (
        getMany.mock.contexts[0] as SelectQueryBuilder<Article>
      ).getQuery();
      getMany.mockRestore();

      expect(page.body.items.map((item) => item.id)).toEqual([newer, older]);
      expect(page.body.next_cursor).toBeNull();
      expect(sql).not.toMatch(/"body"/);
      expect(Object.keys(page.body.items[0]).sort()).toEqual(
        [
          'author_address',
          'author_name',
          'cover_url',
          'created_at',
          'excerpt',
          'id',
          'language',
          'post_id',
          'published_at',
          'reading_minutes',
          'status',
          'title',
          'updated_at',
        ].sort(),
      );
    });

    it('refuses invalid cursors, limits and authors', async () => {
      const bad = (text: string) => Buffer.from(text).toString('base64url');
      for (const query of [
        { cursor: 'not-a-cursor' },
        { cursor: bad('2026-12-01T10:00:00.000Z|bad id!') },
        { cursor: bad('yesterday|some-id') },
        { limit: 0 },
        { limit: 500 },
        { author: 'ak_nope' },
        { status: 'hidden' },
        { status: 'all' },
      ])
        await listed(query).expect(400);
    });
  });

  describe('drafts', () => {
    const drafts = (token?: string, query: Record<string, unknown> = {}) => {
      const req = api()
        .get('/api/articles')
        .query({ status: 'draft', ...query });
      return token ? req.set(bearer(token)) : req;
    };

    it("lists only the signed-in writer's drafts, last edited first, privately", async () => {
      const writer = await signIn();
      const other = await signIn();
      const older = (await create(writer.token, { title: 'Older' }).expect(201))
        .body.id;
      const newer = (await create(writer.token, { title: 'Newer' }).expect(201))
        .body.id;
      await published(writer.token);
      const hidden = (await create(writer.token).expect(201)).body.id;
      await ds.query(`UPDATE articles SET status = 'hidden' WHERE id = $1`, [
        hidden,
      ]);
      await create(other.token).expect(201);
      await edit(writer.token, older, { title: 'Older, edited' }).expect(200);

      const page = await drafts(writer.token).expect(200);
      expect(page.body.items.map((item) => item.id)).toEqual([older, newer]);
      expect(page.body.items[0]).not.toHaveProperty('body');
      expect(page.body.items[0]).toMatchObject({
        status: 'draft',
        title: 'Older, edited',
      });
      expect(page.headers['cache-control']).toBe('private, no-store');

      // Naming yourself is fine; naming anyone else is refused.
      await drafts(writer.token, { author: writer.account.address }).expect(
        200,
      );
      await drafts(writer.token, { author: other.account.address }).expect(403);
    });

    it('needs a live session and never reaches the public listing', async () => {
      const writer = await signIn();
      await create(writer.token).expect(201);
      const anonymous = await drafts().expect(401);
      expect(anonymous.headers['cache-control']).toBe('private, no-store');
      await drafts(writer.account.address).expect(401);
      await drafts('Bearer ' + 'f'.repeat(64)).expect(401);
      const open = await api()
        .get('/api/articles')
        .query({ author: writer.account.address })
        .expect(200);
      expect(open.body.items).toEqual([]);
      expect(open.headers['cache-control']).toBeUndefined();
    });

    it('pages through drafts edited within the same millisecond', async () => {
      const { account, token } = await signIn();
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1)
        ids.push((await create(token).expect(201)).body.id);
      // Distinct microseconds the cursor cannot carry.
      await ds.query(
        `UPDATE articles
            SET updated_at = '2026-12-01T10:00:00.123Z'::timestamptz
                + (random() * 900)::int * interval '1 microsecond'
          WHERE author_address = $1`,
        [account.address],
      );
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await drafts(token, {
          limit: 2,
          ...(cursor ? { cursor } : {}),
        }).expect(200);
        seen.push(...page.body.items.map((item) => item.id));
        cursor = page.body.next_cursor ?? undefined;
      } while (cursor);
      expect(seen).toEqual([...ids].sort().reverse());
    });

    it('keeps reads made with a token out of shared caches', async () => {
      const { token } = await signIn();
      const id = await published(token);
      const read = (path: string) => api().get(path).set('Origin', WEB);
      const open = await read(`/api/articles/${id}`).expect(200);
      expect(open.headers['cache-control']).toBeUndefined();
      expect(open.headers.vary).toBe('Origin, Authorization');
      expect(open.headers['access-control-allow-origin']).toBe(WEB);
      const own = await read(`/api/articles/${id}`)
        .set(bearer(token))
        .expect(200);
      expect(own.headers['cache-control']).toBe('private, no-store');
      expect(own.headers.vary).toBe('Origin, Authorization');

      // The published list reads no token, so it stays cacheable.
      const list = await read('/api/articles').set(bearer(token)).expect(200);
      expect(list.headers['cache-control']).toBeUndefined();
      expect(list.headers.vary).toBe('Origin');
    });
  });
});
