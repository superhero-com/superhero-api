/**
 * Articles over real HTTP and PostgreSQL: the list and reads come from a
 * `posts` table shaped like the chain index, documents are pinned to an
 * in-memory IPFS stand-in that computes real CIDs, and images are checked
 * against real profile image catalog rows.
 */
import 'dotenv/config';
import {
  ServiceUnavailableException,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { MemoryAccount } from '@aeternity/aepp-sdk';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { RateLimitGuard } from '@/api-core/guards/rate-limit.guard';
import { registerBodyParsers } from '@/body-parsers';
import { Articles1797840000000 } from '@/migrations/1797840000000-Articles';
import { DropArticleTables1797926400000 } from '@/migrations/1797926400000-DropArticleTables';
import { ProfileMediaAuth } from '@/profile-media/profile-media-auth.service';
import { ArticleCovers } from '@/profile-media/article-covers.service';
import { ProfileMediaAssets } from '@/profile-media/profile-media-assets.service';
import { ProfileMediaRemote } from '@/profile-media/profile-media-remote.service';
import { ProfileMediaDatabase } from '@/profile-media/profile-media-database.service';
import { PROFILE_MEDIA_CONFIG } from '@/profile-media/profile-media.config';
import { ArticleDocuments } from './article-documents.service';
import {
  ArticleFile,
  ArticleStorage,
  documentCid,
} from './article-storage.service';
import { ArticlesController } from './articles.controller';
import { ArticlesReader } from './articles-reader.service';

const d = process.env.DB_HOST ? describe : describe.skip;

const ALICE = MemoryAccount.generate().address;
const BOB = MemoryAccount.generate().address;
const SCOPE = 'ae_uat:ct_test';
const img = (c: string) => `bafy${c.repeat(55)}`;
const imageRef = (c: string) => `ipfs:superhero:images:${img(c)}`;

/** Pins in memory with the same CID rule as IPFS. */
class MemoryStorage {
  readonly network = 'ae_uat';
  readonly pinned = new Map<string, ArticleFile[]>();
  up = true;
  get configured() {
    return true;
  }
  async healthy() {
    return this.up;
  }
  async pin(files: ArticleFile[]) {
    const cid = await documentCid(files);
    this.pinned.set(cid, files);
    return cid;
  }
  async read(cid: string) {
    const files = this.pinned.get(cid);
    if (!files) throw new Error('missing');
    return Object.fromEntries(files.map((f) => [f.name, f.data]));
  }
}

d('articles on chain and IPFS (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let app: NestExpressApplication;
  const storage = new MemoryStorage();
  let postNumber = 100;
  let clock = Date.UTC(2026, 11, 21, 10);

  const sessions: Record<string, string> = {
    [`Bearer ${'a'.repeat(64)}`]: ALICE,
    [`Bearer ${'b'.repeat(64)}`]: BOB,
  };

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      migrations: [Articles1797840000000, DropArticleTables1797926400000],
      seedSql: [
        // Minimal copies of the chain index and catalog tables these routes read.
        `CREATE TABLE posts (id varchar PRIMARY KEY, post_id varchar, sender_address varchar NOT NULL, content varchar NOT NULL, media json NOT NULL DEFAULT '[]', is_hidden boolean NOT NULL DEFAULT false, created_at timestamp NOT NULL DEFAULT now())`,
        `CREATE TABLE profile_cache (address varchar PRIMARY KEY, fullname varchar, username varchar, chain_name varchar, public_name varchar)`,
        `CREATE TABLE profile_media_rates (scope text NOT NULL, key text NOT NULL, bucket bigint NOT NULL, count integer NOT NULL, expires_at timestamptz NOT NULL, PRIMARY KEY(scope,key,bucket))`,
        `CREATE TABLE profile_media_assets (scope text NOT NULL, cid varchar(100) NOT NULL, address varchar(100) NOT NULL, role text NOT NULL, screen_status text DEFAULT 'no_flags', screen_policy text DEFAULT 'still-image-v1', ready boolean NOT NULL DEFAULT false, last_linked_at timestamptz, cleanup_requested_at timestamptz, deleted_at timestamptz, PRIMARY KEY(scope,cid))`,
      ],
    });
    ds = db.dataSource;
    await ds.query(
      `INSERT INTO profile_cache(address, public_name) VALUES ($1, 'Alice')`,
      [ALICE],
    );
    await ds.query(
      `INSERT INTO profile_media_assets(scope,cid,address,role,ready) VALUES
       ($1,$2,$4,'post',true), ($1,$3,$4,'post',true), ($1,$5,$6,'post',true), ($1,$7,$4,'post',false)`,
      [SCOPE, img('a'), img('b'), ALICE, img('c'), BOB, img('d')],
    );

    const media = { enabled: true, network: 'ae_uat', scope: SCOPE } as any;
    const auth = new ProfileMediaAuth(ds as any, media);
    auth.authenticate = async (header) => {
      if (!header || !sessions[header]) throw new UnauthorizedException();
      return sessions[header];
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [ArticlesController],
      providers: [
        ArticlesReader,
        ArticleDocuments,
        { provide: DataSource, useValue: ds },
        { provide: ArticleStorage, useValue: storage },
        { provide: ProfileMediaDatabase, useValue: ds },
        { provide: PROFILE_MEDIA_CONFIG, useValue: media },
        { provide: ProfileMediaAuth, useValue: auth },
      ],
    })
      .overrideGuard(RateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({
      rawBody: true,
      bodyParser: false,
      logger: false,
    });
    app.setGlobalPrefix('api');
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

  beforeEach(() => ds.query('DELETE FROM profile_media_rates'));

  afterAll(async () => {
    await app?.close();
    await db?.drop();
  }, 60_000);

  const api = () => request(app.getHttpServer());
  const alice = `Bearer ${'a'.repeat(64)}`;
  const bob = `Bearer ${'b'.repeat(64)}`;

  /** What the indexer stores after the wallet sends `post_without_tip`. */
  const chainPost = async (
    sender: string,
    content: string,
    media: string[],
    extra: { parent?: string; hidden?: boolean } = {},
  ) => {
    const id = `${postNumber++}_v3`;
    clock += 60_000;
    await ds.query(
      `INSERT INTO posts(id, post_id, sender_address, content, media, is_hidden, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        id,
        extra.parent ?? null,
        sender,
        content,
        JSON.stringify(media),
        !!extra.hidden,
        new Date(clock),
      ],
    );
    return id;
  };

  const publish = async (
    token: string,
    sender: string,
    body: Record<string, unknown>,
  ) => {
    const res = await api()
      .post('/api/articles/documents')
      .set('Authorization', token)
      .send(body)
      .expect(200);
    return {
      doc: res.body,
      id: await chainPost(sender, res.body.content, res.body.media),
    };
  };

  it('dropped the tables of the database version', async () => {
    const tables = await ds.query(
      `SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename IN ('articles','article_auth')`,
    );
    expect(tables).toEqual([]);
    // Runs again (and on a database that never had them) without failing.
    const runner = ds.createQueryRunner();
    await new DropArticleTables1797926400000().up(runner);
    await runner.release();
  });

  it('pins the document with its images and reads it back from chain + IPFS', async () => {
    const body = `First paragraph of the story.\n\n![inline](${imageRef('b')}-preview)\n\nMore text from a café.`;
    const { doc, id } = await publish(alice, ALICE, {
      title: '  My   first article ',
      body,
      cover: imageRef('a'),
      language: 'en',
    });
    expect(doc.reference).toBe(`ipfs:superhero:articles:${doc.cid}`);
    expect(doc.content).toBe(
      'My first article\n\nFirst paragraph of the story.',
    );
    expect(doc.media).toEqual([doc.reference, imageRef('a')]);
    expect(doc.manifest).toMatchObject({
      version: 1,
      kind: 'superhero-article',
      network: 'ae_uat',
      owner: ALICE,
      title: 'My first article',
      language: 'en',
      cover: imageRef('a'),
      images: [img('a'), img('b')],
      supersedes: null,
    });
    // The images are now retained like post attachments.
    const kept = await ds.query(
      `SELECT cid FROM profile_media_assets WHERE last_linked_at IS NOT NULL ORDER BY cid`,
    );
    expect(kept.map((r: { cid: string }) => r.cid)).toEqual([
      img('a'),
      img('b'),
    ]);

    const read = await api().get(`/api/articles/${id}`).expect(200);
    expect(read.body).toMatchObject({
      id,
      cid: doc.cid,
      title: 'My first article',
      excerpt: 'First paragraph of the story.',
      cover: imageRef('a'),
      author_address: ALICE,
      author_name: 'Alice',
      body,
      language: 'en',
      images: [img('a'), img('b')],
      edited: false,
    });
  });

  it('allows flagged cover and inline references but waits for a completed scan', async () => {
    for (const status of [null, 'review', 'blocked']) {
      await ds.query(
        'UPDATE profile_media_assets SET screen_status=$1 WHERE cid=$2',
        [status, img('a')],
      );
      try {
        for (const input of [
          { body: 'body', cover: imageRef('a') },
          { body: `![old](${imageRef('a')})` },
        ]) {
          await api()
            .post('/api/articles/documents')
            .set('Authorization', alice)
            .send({ title: 'T', ...input })
            .expect(status ? 200 : 400);
        }
      } finally {
        await ds.query(
          "UPDATE profile_media_assets SET screen_status='no_flags' WHERE cid=$1",
          [img('a')],
        );
      }
    }
  });

  it('rejects images that are not Superhero uploads of this wallet', async () => {
    for (const body of [
      '![x](https://tracker.example/p.gif)',
      '<img src="https://x.example/a.png">',
      `![bob's](${imageRef('c')})`,
      `![not ready](${imageRef('d')})`,
    ])
      await api()
        .post('/api/articles/documents')
        .set('Authorization', alice)
        .send({ title: 'T', body })
        .expect(400);
    await api()
      .post('/api/articles/documents')
      .set('Authorization', alice)
      .send({ title: 'T', body: 'x', cover: 'https://x.example/c.webp' })
      .expect(400);
    await api()
      .post('/api/articles/documents')
      .send({ title: 'T', body: 'x' })
      .expect(401);
  });

  it('fails closed when storage is down and keeps reads of the index working', async () => {
    storage.up = false;
    try {
      await api()
        .post('/api/articles/documents')
        .set('Authorization', alice)
        .send({ title: 'T', body: 'x' })
        .expect(503);
      expect((await api().get('/api/articles/config')).body.enabled).toBe(
        false,
      );
      await api().get('/api/articles').expect(200);
    } finally {
      storage.up = true;
    }
  });

  it('shows the newest edit by the same writer and ignores edits by others', async () => {
    const { id } = await publish(alice, ALICE, {
      title: 'Draft one',
      body: 'v1',
    });
    const edit = await publish(alice, ALICE, {
      title: 'Draft two',
      body: 'v2 text',
      supersedes: id,
    });
    expect(edit.doc.media).toEqual([edit.doc.reference, `article-edit:${id}`]);
    // Bob cannot take over Alice's article by posting the marker himself.
    const { doc: bobs } = await publish(bob, BOB, { title: 'Bob', body: 'no' });
    const forged = await chainPost(BOB, 'Hijack', [
      bobs.reference,
      `article-edit:${id}`,
    ]);

    const read = await api().get(`/api/articles/${id}`).expect(200);
    expect(read.body).toMatchObject({
      id,
      title: 'Draft two',
      body: 'v2 text',
      edited: true,
      cid: edit.doc.cid,
    });
    // The edit post's own id opens the same article.
    expect((await api().get(`/api/articles/${edit.id}`)).body.id).toBe(id);
    await api().get(`/api/articles/${forged}`).expect(404);

    const list = (await api().get('/api/articles?author=' + ALICE)).body;
    const titles = list.items.map((item: { title: string }) => item.title);
    expect(titles).toContain('Draft two');
    expect(titles).not.toContain('Draft one');
    expect(list.items.find((i: { id: string }) => i.id === edit.id)).toBe(
      undefined,
    );

    const markerOnly = await chainPost(ALICE, 'No document', [
      'article-edit:' + id,
    ]);
    await api()
      .get('/api/articles/' + markerOnly)
      .expect(404);
    await chainPost(ALICE, 'Bad CID', [
      'ipfs:superhero:articles:invalid',
      'article-edit:' + id,
    ]);

    // The summary is the list item, without asking IPFS for it.
    const reads = jest.spyOn(storage, 'read');
    for (const version of [id, edit.id])
      expect(
        (await api().get(`/api/articles/${version}/summary`).expect(200)).body,
      ).toEqual(list.items.find((i: { id: string }) => i.id === id));
    await api().get(`/api/articles/${forged}/summary`).expect(404);
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
  });

  it("pins a new version only of the writer's own article", async () => {
    const { id } = await publish(alice, ALICE, { title: 'Mine', body: 'v1' });
    const edit = await publish(alice, ALICE, {
      title: 'Mine',
      body: 'v2',
      supersedes: id,
    });
    const plain = await chainPost(ALICE, 'just a post', []);
    const comment = await chainPost(ALICE, 'reply', [edit.doc.reference], {
      parent: plain,
    });
    const hidden = await chainPost(ALICE, 'hidden', [edit.doc.reference], {
      hidden: true,
    });
    await ds.query(`UPDATE profile_media_assets SET last_linked_at = NULL`);
    const pinned = storage.pinned.size;
    const supersede = (token: string, supersedes: string) =>
      api()
        .post('/api/articles/documents')
        .set('Authorization', token)
        .send({ title: 'T', body: `![x](${imageRef('a')})`, supersedes });

    expect((await supersede(bob, id).expect(400)).body.message).toMatch(
      /your own articles/,
    );
    for (const other of [edit.id, plain, comment, hidden])
      await supersede(alice, other).expect(400);
    expect(
      (await supersede(alice, '999999_v3').expect(409)).body.message,
    ).toMatch(/try again shortly/i);

    expect(storage.pinned.size).toBe(pinned);
    const kept = await ds.query(
      `SELECT cid FROM profile_media_assets WHERE last_linked_at IS NOT NULL`,
    );
    expect(kept).toEqual([]);

    await supersede(alice, id).expect(200);
    await ds.query(`DELETE FROM posts WHERE id = ANY($1::text[])`, [
      [id, edit.id, plain, comment, hidden],
    ]);
  });

  it('lists only top-level, visible article posts, newest first, with a cursor', async () => {
    await chainPost(ALICE, 'just a post', []);
    const hidden = await publish(alice, ALICE, { title: 'Hidden', body: 'h' });
    await ds.query(`UPDATE posts SET is_hidden = true WHERE id = $1`, [
      hidden.id,
    ]);
    const parent = await chainPost(ALICE, 'parent', []);
    await chainPost(
      ALICE,
      'reply',
      [hidden.doc.reference, `comment:${parent}`],
      {
        parent,
      },
    );
    await chainPost(ALICE, 'bad', ['ipfs:superhero:articles:bafynotacid']);
    const all = [];
    let cursor: string | null = null;
    do {
      const page = (
        await api()
          .get('/api/articles')
          .query({ limit: 1, ...(cursor ? { cursor } : {}) })
          .expect(200)
      ).body;
      expect(page.items).toHaveLength(1);
      all.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor);
    const titles = all.map((item: { title: string }) => item.title);
    expect(titles).not.toContain('Hidden');
    expect(titles).not.toContain('just a post');
    expect(titles).not.toContain('reply');
    expect(titles).not.toContain('Hijack');
    expect(titles).toEqual(['Bob', 'Draft two', 'My first article']);
    expect(new Set(all.map((i: { id: string }) => i.id)).size).toBe(all.length);
    await api().get(`/api/articles/${hidden.id}`).expect(404);
    await api().get('/api/articles/not-an-id').expect(404);
    for (const cursor of [
      'bad',
      Buffer.from('2026-02-31 00:00:00|123_v3').toString('base64url'),
      Buffer.from('2026-02-01 00:00:00|123_v3|extra').toString('base64url'),
    ])
      await api().get('/api/articles').query({ cursor }).expect(400);
  });

  it('keeps unused images eligible for cleanup on pin failure and rechecks them after pinning', async () => {
    const send = () =>
      api()
        .post('/api/articles/documents')
        .set('Authorization', bob)
        .send({ title: 'Post', body: 'Text', cover: imageRef('c') });
    const pin = storage.pin.bind(storage);
    const spy = jest.spyOn(storage, 'pin');
    try {
      spy.mockRejectedValueOnce(new ServiceUnavailableException());
      await send().expect(503);
      spy.mockImplementationOnce(async (files) => {
        await ds.query(
          'UPDATE profile_media_assets SET cleanup_requested_at=now() WHERE cid=$1',
          [img('c')],
        );
        return pin(files);
      });
      await send().expect(400);
      expect(
        await ds.query(
          'SELECT last_linked_at FROM profile_media_assets WHERE cid=$1',
          [img('c')],
        ),
      ).toEqual([{ last_linked_at: null }]);
    } finally {
      spy.mockRestore();
      await ds.query(
        'UPDATE profile_media_assets SET cleanup_requested_at=NULL WHERE cid=$1',
        [img('c')],
      );
    }
  });

  it('checks cached documents against the cover, title and edit target of each post', async () => {
    const { id, doc } = await publish(alice, ALICE, {
      title: 'Original',
      body: 'Text',
    });
    await api()
      .get('/api/articles/' + id)
      .expect(200);
    for (const invalid of [
      await chainPost(ALICE, 'Different title', doc.media),
      await chainPost(ALICE, doc.content, [...doc.media, imageRef('b')]),
      await chainPost(ALICE, doc.content, [...doc.media, 'article-edit:' + id]),
    ])
      await api()
        .get('/api/articles/' + invalid)
        .expect(404);
  });

  it('hides an article whose document names another owner', async () => {
    const { doc } = await publish(bob, BOB, { title: 'Bob', body: 'b' });
    // Alice reposts Bob's document reference as her own article.
    const id = await chainPost(ALICE, 'Bob', [doc.reference]);
    await api().get(`/api/articles/${id}`).expect(404);
  });

  it.each([
    ['a null character', '\u0000'],
    ['the first half of a surrogate pair', '\ud83d'],
    ['the second half of a surrogate pair', '\ude00'],
  ])('keeps listing articles when one holds %s', async (_, unreadable) => {
    const { doc, id } = await publish(bob, BOB, { title: 'Good', body: 'b' });
    const other = await chainPost(BOB, 'Other', [
      doc.reference,
      `https://x.example/${unreadable}.png`,
    ]);
    try {
      const list = await api().get('/api/articles?limit=2').expect(200);
      expect(list.body.items.map((i: { id: string }) => i.id)).toEqual([
        other,
        id,
      ]);
      await api().get(`/api/articles/${id}`).expect(200);
    } finally {
      await ds.query('DELETE FROM posts WHERE id = $1', [other]);
    }
  });

  it('recovers only the current author’s screened cover across catalogs without taking ownership', async () => {
    const media = { enabled: true, network: 'ae_uat', scope: 'reader' } as any;
    const { id } = await publish(alice, ALICE, {
      title: 'First version',
      body: 'No cover',
    });
    const { doc } = await publish(alice, ALICE, {
      title: 'With cover',
      body: 'Edited',
      cover: imageRef('b'),
      supersedes: id,
    });
    // Quoting the document as another writer must never authorize its image.
    await chainPost(BOB, doc.content, doc.media);
    await chainPost(BOB, 'Unavailable repost', [
      'ipfs:superhero:articles:' + img('z'),
      imageRef('b'),
    ]);
    const flagged = await publish(bob, BOB, {
      title: 'Flagged',
      body: 'Photo',
      cover: imageRef('c'),
    });
    const files = ['image.webp', 'thumb.webp'].map((name) => ({
      name,
      bytes: 42,
      sha256: 'e'.repeat(64),
    }));
    const transfer = jest.fn(async (_route, { cid }) => ({
      version: 1,
      cid,
      files,
      owner: cid === img('b') ? ALICE : BOB,
      screening: {
        policy: 'still-image-v1',
        status: cid === img('b') ? 'no_flags' : 'review',
      },
    }));
    const remote = new ProfileMediaRemote(media, { request: transfer } as any);
    const deliver = jest
      .spyOn(remote, 'location')
      .mockResolvedValue('temporary-ticket');
    const restricted = jest
      .spyOn(remote, 'restrictedImage')
      .mockResolvedValue(Buffer.from('private'));
    const covers = new ArticleCovers(
      ds as any,
      app.get(ArticlesReader),
      remote,
    );
    const assets = new ProfileMediaAssets(ds as any, remote, media, covers);
    const ready = async (cid: string) => {
      for (let i = 0; i < 80; i++) {
        const { visibility } = await assets.visibility(cid);
        if (visibility !== 'pending') return visibility;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('Cover still pending');
    };
    try {
      await expect(assets.visibility(img('z'))).rejects.toMatchObject({
        status: 404,
      });
      await expect(
        assets.image(img('b'), 'manifest.json'),
      ).rejects.toMatchObject({ status: 404 });
      expect(transfer).not.toHaveBeenCalled();
      await expect(assets.visibility(img('b'))).resolves.toEqual({
        visibility: 'pending',
      });
      expect(
        await Promise.all([ready(img('b')), ready(img('b')), ready(img('c'))]),
      ).toEqual(['visible', 'visible', 'hidden']);
      expect(transfer).toHaveBeenCalledTimes(2);
      expect(transfer.mock.calls.map((call) => call[1])).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            operation: 'article-cover',
            cid: img('b'),
            authors: [ALICE],
          }),
          expect.objectContaining({
            operation: 'article-cover',
            cid: img('c'),
            authors: [BOB],
          }),
        ]),
      );
      await expect(assets.image(img('b'), 'thumb.webp')).resolves.toBe(
        'temporary-ticket',
      );
      await expect(assets.image(img('c'), 'image.webp')).rejects.toMatchObject({
        status: 404,
      });
      expect(restricted).not.toHaveBeenCalled();
      await expect(assets.image(img('c'), 'image.webp', true)).resolves.toEqual(
        Buffer.from('private'),
      );
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(
        await ds.query('SELECT cid FROM profile_media_assets WHERE scope=$1', [
          media.scope,
        ]),
      ).toEqual([]);
      // Local cleanup and deletion always take priority over a cached receipt.
      await ds.query(
        `INSERT INTO profile_media_assets(scope,cid,address,role,ready,deleted_at)
        VALUES ($1,$2,$3,'post',true,now())`,
        [media.scope, img('b'), ALICE],
      );
      await expect(
        assets.image(img('b'), 'image.webp', true),
      ).rejects.toMatchObject({ status: 404 });
      await ds.query('DELETE FROM profile_media_assets WHERE scope=$1', [
        media.scope,
      ]);
      await ds.query('UPDATE posts SET is_hidden=true WHERE id=$1', [
        flagged.id,
      ]);
      await expect(
        assets.image(img('c'), 'image.webp', true),
      ).rejects.toMatchObject({ status: 404 });
      await publish(alice, ALICE, {
        title: 'Cover removed',
        body: 'New text',
        supersedes: id,
      });
      await expect(assets.image(img('b'), 'thumb.webp')).rejects.toMatchObject({
        status: 404,
      });
      expect(deliver).toHaveBeenCalledTimes(1);
    } finally {
      await covers.onModuleDestroy();
    }
  });

  it('keeps covers pending for every viewer when screening is unavailable', async () => {
    const media = { enabled: true, scope: 'reader' } as any;
    await publish(alice, ALICE, {
      title: 'Screening unavailable',
      body: 'Waiting',
      cover: imageRef('a'),
    });
    const request = jest
      .fn()
      .mockRejectedValue(new ServiceUnavailableException());
    const remote = new ProfileMediaRemote(media, { request } as any);
    const covers = new ArticleCovers(
      ds as any,
      app.get(ArticlesReader),
      remote,
    );
    const assets = new ProfileMediaAssets(ds as any, remote, media, covers);
    try {
      await expect(assets.visibility(img('a'))).resolves.toEqual({
        visibility: 'pending',
      });
      for (let i = 0; !request.mock.calls.length && i < 80; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(request).toHaveBeenCalledTimes(1);
      await expect(assets.visibility(img('a'))).resolves.toEqual({
        visibility: 'pending',
      });
      await expect(
        assets.image(img('a'), 'image.webp', true),
      ).rejects.toMatchObject({ status: 404 });
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      await covers.onModuleDestroy();
    }
  });

  describe('the limits on documents', () => {
    const send = (token: string, fields: Record<string, unknown> = {}) =>
      api()
        .post('/api/articles/documents')
        .set('Authorization', token)
        .send({ title: 'T', body: 'x', ...fields });
    const anHourPasses = () =>
      ds.query(
        `DELETE FROM profile_media_rates WHERE expires_at < now() + interval '2 hours'`,
      );

    it('let one wallet pin 30 an hour and 40 a day', async () => {
      for (let n = 0; n < 30; n++) await send(alice).expect(200);
      await send(alice).expect(429);
      await anHourPasses();
      for (let n = 0; n < 10; n++) await send(alice).expect(200);
      const pins = jest.spyOn(storage, 'pin');

      const refused = await send(alice).expect(429);

      expect(refused.body.message).toBe('Too many requests. Try again later.');
      expect(pins).not.toHaveBeenCalled();
      pins.mockRestore();
      // Had a refused document counted for all wallets, that count would be over 40.
      const [{ highest }] = await ds.query(
        'SELECT max(count) AS highest FROM profile_media_rates',
      );
      expect(highest).toBe(40);
      await send(bob).expect(200);
    });

    it('let all wallets together pin 1000 a day, not counting refused ones', async () => {
      for (const token of [alice, alice, bob]) await send(token).expect(200);
      // Only the shared count is at 3 now.
      await ds.query(
        'UPDATE profile_media_rates SET count = 999 WHERE count = 3',
      );

      await send(bob, { cover: imageRef('a') }).expect(400);
      await send(bob).expect(200);

      for (const token of [alice, bob]) await send(token).expect(429);
    });
  });

  it('pins two documents at once and refuses the others without counting them', async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const pins = jest.spyOn(storage, 'pin').mockImplementation(async () => {
      await answered;
      throw new ServiceUnavailableException('Pin failed');
    });
    const replies: { status: number; message: string }[] = [];
    const send = (token: string) =>
      api()
        .post('/api/articles/documents')
        .set('Authorization', token)
        .send({ title: 'T', body: 'x' });
    const sent = Promise.all(
      [alice, bob, alice, bob, alice].map(async (token) => {
        const { status, body } = await send(token);
        replies.push({ status, message: body.message });
      }),
    );
    try {
      const deadline = Date.now() + 2_000;
      while (
        (replies.length < 3 || pins.mock.calls.length < 2) &&
        Date.now() < deadline
      )
        await new Promise((resolve) => setTimeout(resolve, 5));

      expect(replies).toEqual(
        Array(3).fill({
          status: 503,
          message: expect.stringMatching(/too many articles/i),
        }),
      );
      expect(pins).toHaveBeenCalledTimes(2);
      const [{ highest }] = await ds.query(
        'SELECT max(count) AS highest FROM profile_media_rates',
      );
      expect(highest).toBe(2);
    } finally {
      answer();
      await sent;
      pins.mockRestore();
    }
    // Failed pins make room again.
    await send(alice).expect(200);
  });

  describe('reading from IPFS', () => {
    const read = (id: string) =>
      api()
        .get(`/api/articles/${id}`)
        .then(({ status }) => status);
    const publishMany = async (count: number) => {
      const ids: string[] = [];
      for (let n = 0; n < count; n++) {
        const title = `Read ${postNumber}`;
        ids.push((await publish(alice, ALICE, { title, body: title })).id);
      }
      return ids;
    };
    let reads: jest.SpyInstance;
    let answer: () => void;

    beforeEach(() => {
      reads = jest.spyOn(storage, 'read');
    });
    afterEach(() => {
      // Reads a failed test left open would keep the app from closing.
      answer?.();
      jest.restoreAllMocks();
    });

    it('loads four articles at once and refuses the next until one is done', async () => {
      const [opened, next, ...slow] = await publishMany(6);
      expect(await read(opened)).toBe(200);
      const answered = new Promise<void>((resolve) => (answer = resolve));
      reads.mockClear().mockImplementation(async (cid: string) => {
        await answered;
        return MemoryStorage.prototype.read.call(storage, cid);
      });

      const loading = slow.map(read);
      const deadline = Date.now() + 2_000;
      while (reads.mock.calls.length < slow.length && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(reads).toHaveBeenCalledTimes(slow.length);
      const joined = read(slow[0]);
      expect(await read(next)).toBe(503);
      expect(await read(opened)).toBe(200);
      answer();

      expect(await Promise.all([...loading, joined])).toEqual(
        Array(5).fill(200),
      );
      expect(await read(next)).toBe(200);
      expect(reads).toHaveBeenCalledTimes(5);
    });

    it('asks for a document that hung for 20 seconds again after a minute', async () => {
      const [other, ...hung] = await publishMany(5);
      let now = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      reads.mockImplementation(async () => {
        now += 20_000;
        throw new ServiceUnavailableException();
      });
      for (const id of hung) expect(await read(id)).toBe(503);
      reads.mockRestore();
      reads = jest.spyOn(storage, 'read');

      // Failed reads leave room for others.
      expect(await read(other)).toBe(200);
      now += 59_999;
      expect(await read(hung[3])).toBe(503);
      expect(reads).toHaveBeenCalledTimes(1);
      now += 1;
      expect(await read(hung[3])).toBe(200);
    });

    it('asks for a document that failed at once again at once', async () => {
      const [failing] = await publishMany(1);
      jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      reads.mockRejectedValueOnce(new ServiceUnavailableException());

      expect(await read(failing)).toBe(503);
      expect(await read(failing)).toBe(200);
    });

    it('keeps a good article in memory while 200 others fail', async () => {
      const [good] = await publishMany(1);
      expect(await read(good)).toBe(200);
      jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      reads.mockRejectedValue(new ServiceUnavailableException());

      for (let n = 0; n < 200; n++) {
        const cid = await documentCid([
          { name: 'article.md', data: Buffer.from(`Dead ${n}`) },
        ]);
        const reference = `ipfs:superhero:articles:${cid}`;
        expect(await read(await chainPost(ALICE, 'Dead', [reference]))).toBe(
          503,
        );
      }

      expect(await read(good)).toBe(200);
    }, 30_000);
  });
});
