import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { Token } from '@/tokens/entities/token.entity';
import { Post } from '../entities/post.entity';
import { Topic } from '../entities/topic.entity';
import { PostLanguageBackfillService } from './post-language-backfill.service';

const d = process.env.DB_HOST ? describe : describe.skip;

// The same number in every release, or two of them would run at once.
const LOCK = 4019283748;

d('PostLanguageBackfillService (integration)', () => {
  let db: IsolatedDb;
  let service: PostLanguageBackfillService;
  let savedSync: string | undefined;

  const query = (sql: string, params?: unknown[]) =>
    db.dataSource.query(sql, params);
  const store = (rows: Record<string, [content: string, language?: string]>) =>
    db.dataSource.getRepository(Post).insert(
      Object.entries(rows).map(([id, [content, language = null]]) => ({
        id,
        tx_hash: `th_${id}`,
        tx_args: [],
        sender_address: 'ak_a',
        contract_address: 'ct_posts',
        type: 'post',
        content,
        total_comments: 0,
        language,
      })),
    );
  const languages = async () =>
    Object.fromEntries(
      (await query('SELECT id, language FROM posts ORDER BY id')).map((row) => [
        row.id,
        row.language,
      ]),
    );
  const tagged = async () =>
    (await query('SELECT COUNT(language)::int AS count FROM posts'))[0].count;
  /** Holds the lock the way another instance would, until released. */
  const holdLock = async () => {
    const other = db.dataSource.createQueryRunner();
    await other.query('SELECT pg_advisory_lock($1)', [LOCK]);
    return async () => {
      await other.query('SELECT pg_advisory_unlock($1)', [LOCK]);
      await other.release();
    };
  };
  const locks = async () =>
    (
      await query(
        `SELECT COUNT(*)::int AS count FROM pg_locks
         WHERE locktype = 'advisory'
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      )
    )[0].count;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      entities: [Post, Topic, Token],
      migrations: [],
    });
    await db.dataSource.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await query('TRUNCATE posts CASCADE');
    savedSync = process.env.DISABLE_MDW_SYNC;
    delete process.env.DISABLE_MDW_SYNC;
    service = new PostLanguageBackfillService(db.dataSource);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (savedSync === undefined) delete process.env.DISABLE_MDW_SYNC;
    else process.env.DISABLE_MDW_SYNC = savedSync;
  });

  it('tags the posts without a language and leaves the others alone', async () => {
    await store({
      a: ['我喜欢 bitcoin'],
      b: ['gm frens', 'ru'], // wrong on purpose
      c: ['Привет мир'],
      d: ['gm frens'],
      e: ['مرحبا'],
      f: ['123'],
    });

    await service.runBackfill();

    expect(await languages()).toEqual({
      a: 'zh',
      b: 'ru',
      c: 'ru',
      d: 'en',
      e: 'ar',
      f: 'und',
    });
  });

  it('reads no post again once all have a language', async () => {
    await store({ a: ['gm'], b: ['Привет мир'] });
    await service.runBackfill();
    const queries = jest.spyOn(db.dataSource, 'query');

    await service.runBackfill();

    expect(queries).toHaveBeenCalledTimes(1);
  });

  it('works in batches of 500 with a pause after each full one', async () => {
    await query(
      `INSERT INTO posts (id, tx_hash, tx_args, sender_address, contract_address,
                          type, content, total_comments)
       SELECT 'p' || i, 'th_' || i, '[]', 'ak_a', 'ct_posts', 'post', 'gm', 0
       FROM generate_series(1, 1001) i`,
    );
    const { setTimeout } = globalThis;
    const taggedAtPause: number[] = [];
    jest.spyOn(globalThis, 'setTimeout').mockImplementation(((
      run: () => void,
      ms?: number,
      ...args: []
    ) => {
      if (ms !== 250) return setTimeout(run, ms, ...args);
      void tagged().then((count) => {
        taggedAtPause.push(count);
        run();
      });
    }) as typeof setTimeout);

    await service.runBackfill();

    expect(taggedAtPause).toEqual([500, 1000]);
    expect(await tagged()).toBe(1001);
  });

  it('keeps the language a post was given while its batch was worked on', async () => {
    await store({ a: ['gm'], b: ['gm'] });
    const run = db.dataSource.query.bind(db.dataSource);
    const spy = jest.spyOn(db.dataSource, 'query');
    spy.mockImplementationOnce(async (sql, params) => {
      const batch = await run(sql, params);
      await run(`UPDATE posts SET language = 'zh' WHERE id = 'a'`);
      return batch;
    });

    await service.runBackfill();

    expect(await languages()).toEqual({ a: 'zh', b: 'en' });
  });

  it('leaves the work to the instance that holds the lock', async () => {
    await store({ a: ['gm'] });
    const release = await holdLock();
    try {
      await service.runBackfill();
      expect(await languages()).toEqual({ a: null });
      expect(await locks()).toBe(1);
    } finally {
      await release();
    }

    await service.runBackfill();
    expect(await languages()).toEqual({ a: 'en' });
    expect(await locks()).toBe(0);
  });

  it('gives the lock back when it fails, and can run again', async () => {
    await store({ a: ['gm'] });
    await query('ALTER TABLE posts RENAME TO posts_away');
    try {
      await service.runBackfill();
      expect(await locks()).toBe(0);
    } finally {
      await query('ALTER TABLE posts_away RENAME TO posts');
    }

    await service.runBackfill();
    expect(await languages()).toEqual({ a: 'en' });
  });

  it('does not start a second run on top of the first', async () => {
    const connections = jest.spyOn(db.dataSource, 'createQueryRunner');

    const first = service.runBackfill();
    const forFirst = connections.mock.calls.length;
    await service.runBackfill();

    expect(connections).toHaveBeenCalledTimes(forFirst);
    await first;
  });

  describe('at startup', () => {
    /** Starts the service and lists the runs begun after each of the waits. */
    const runsAfter = (...waits: number[]) => {
      const run = jest.spyOn(service, 'runBackfill');
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      service.onModuleInit();
      const runs = waits.map((ms) => {
        jest.advanceTimersByTime(ms);
        return run.mock.calls.length;
      });
      jest.useRealTimers();
      return { runs, first: run.mock.results[0]?.value };
    };

    it('starts 30 s after the app', async () => {
      await store({ a: ['gm'] });

      const { runs, first } = runsAfter(29_999, 1);
      await first;

      expect(runs).toEqual([0, 1]);
      expect(await languages()).toEqual({ a: 'en' });
    });

    it('stays off on an instance that does not sync', async () => {
      process.env.DISABLE_MDW_SYNC = 'true';
      await store({ a: ['gm'] });

      expect(runsAfter(60_000).runs).toEqual([0]);
      await service.runBackfill();

      expect(await languages()).toEqual({ a: null });
    });
  });
});
