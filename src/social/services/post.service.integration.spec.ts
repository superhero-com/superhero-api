import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { ACTIVE_NETWORK } from '@/configs';
import {
  createIsolatedDatabase,
  IsolatedDb,
  refuseWrites,
} from '@/test/harness/db';
import { SOCIAL_ENTITIES } from '@/test/harness/social-plugins';
import { Tip } from '@/tipping/entities/tip.entity';
import {
  POST_CONTRACTS,
  POST_SYNC_VERSION,
} from '../config/post-contracts.config';
import { Post } from '../entities/post.entity';
import { Topic } from '../entities/topic.entity';
import { PostService } from './post.service';

// Retries wait 3 s each.
jest.mock('@/configs/constants', () => ({
  ...jest.requireActual('@/configs/constants'),
  WAIT_TIME_WHEN_REQUEST_FAILED: 1,
}));

const d = process.env.DB_HOST ? describe : describe.skip;

const [{ contractAddress: CONTRACT }] = POST_CONTRACTS;
const AUTHOR = 'ak_2Lfsna6eLBgbnppHN71yQVkmNiQhwssiQmmiN4ZpFojp2kpVMn';
const POSTED_AT = 1_797_926_667_484;
const IMAGE = 'https://example.com/cat.png';

/** A post as the middleware returns it. `media` is the contract's list argument. */
const postTx = (id: number, content: string, media: string[] = []) => ({
  hash: `th_hashOfPost${id}`,
  block_height: 1_399_905,
  micro_time: POSTED_AT + id,
  tx: {
    type: 'ContractCallTx',
    function: 'post_without_tip',
    caller_id: AUTHOR,
    contract_id: CONTRACT,
    arguments: [
      { type: 'string', value: content },
      {
        type: 'list',
        value: media.map((value) => ({ type: 'string', value })),
      },
    ],
    return: { type: 'int', value: id },
    return_type: 'ok',
  },
});
type PostTx = ReturnType<typeof postTx>;

d('PostService (integration)', () => {
  let db: IsolatedDb;
  let posts: Repository<Post>;
  let topics: Repository<Topic>;
  let service: PostService;
  let queueTrending: jest.Mock;
  let fetchMock: jest.SpyInstance;

  const respond = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });

  /** Serves the pages in order, each linking to the next. */
  const serve = (...pages: PostTx[][]) =>
    fetchMock.mockImplementation(async (url: string) => {
      const page = Number(new URL(url).searchParams.get('cursor') ?? 0);
      return respond({
        data: pages[page] ?? [],
        next:
          page + 1 < pages.length
            ? `/v3/transactions?cursor=${page + 1}`
            : null,
      });
    });
  const pull = async (...pages: PostTx[][]) => {
    serve(...pages);
    await service.pullLatestPostsForContracts();
  };

  const stored = (id: number) =>
    posts.findOne({ where: { id: `${id}_v3` }, relations: { topics: true } });
  const storedIds = async () =>
    (await posts.find({ order: { created_at: 'ASC' } })).map(({ id }) => id);
  /** `[parent, whole-thread reply count]` of a post. */
  const threadOf = async (id: number) => {
    const post = await stored(id);
    return [post.post_id, post.total_comments];
  };
  const topicCounts = async () =>
    Object.fromEntries(
      (await topics.find()).map(({ name, post_count }) => [name, post_count]),
    );

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      entities: SOCIAL_ENTITIES,
      migrations: [],
    });
    await db.dataSource.synchronize();
    posts = db.dataSource.getRepository(Post);
    topics = db.dataSource.getRepository(Topic);
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query(
      'TRUNCATE accounts, posts, topics, post_topics CASCADE',
    );
    fetchMock = jest.spyOn(globalThis, 'fetch');
    queueTrending = jest.fn().mockResolvedValue(undefined);
    service = new PostService(posts, topics, {
      queueTrendingScoresForSymbols: queueTrending,
    } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('a pulled post', () => {
    it('is stored with everything the transaction says', async () => {
      const tx = postTx(7, '  Buy #MyToken, it is great!  ', [IMAGE]);

      await pull([tx]);

      expect(await stored(7)).toEqual({
        id: '7_v3',
        slug: 'buy-mytoken-it-is-great-7',
        type: 'post_without_tip',
        tx_hash: tx.hash,
        tx_args: tx.tx.arguments,
        sender_address: AUTHOR,
        contract_address: CONTRACT,
        content: 'Buy #MyToken, it is great!',
        language: 'en',
        token_mentions: ['MYTOKEN'],
        topics: [expect.objectContaining({ name: 'my-token', post_count: 1 })],
        media: [IMAGE],
        post_id: null,
        total_comments: 0,
        is_hidden: false,
        version: POST_SYNC_VERSION,
        created_at: new Date(tx.micro_time),
      });
    });

    it.each([
      ['hidden', true],
      ['https://example.com/hidden-valley.gif', false],
    ])('with "%s" attached is hidden: %s', async (argument, hidden) => {
      await pull([postTx(1, 'hello', [argument])]);

      expect(await stored(1)).toMatchObject({ is_hidden: hidden });
    });

    it('gets a slug cut to 60 characters before the id', async () => {
      await pull([postTx(1, 'a'.repeat(200))]);

      expect((await stored(1)).slug).toBe(`${'a'.repeat(60)}-1`);
    });

    it('is named after its hash when the call returned nothing', async () => {
      const tx = postTx(1, 'hello');
      tx.tx.return = undefined;

      await pull([tx]);

      expect(await storedIds()).toEqual([`${tx.hash.slice(-8)}_v3`]);
    });

    it('may be an image without a caption', async () => {
      await pull([postTx(1, '', [IMAGE])]);

      expect(await stored(1)).toMatchObject({ content: '', media: [IMAGE] });
    });
  });

  describe('pulling', () => {
    it('asks for the calls of the post contract and follows every page', async () => {
      await pull([postTx(1, 'one'), postTx(2, 'two')], [postTx(3, 'three')]);

      expect(await storedIds()).toEqual(['1_v3', '2_v3', '3_v3']);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        `${ACTIVE_NETWORK.middlewareUrl}/v3/transactions?direction=forward&limit=100&type=contract_call&contract=${CONTRACT}`,
        `${ACTIVE_NETWORK.middlewareUrl}/v3/transactions?cursor=1`,
      ]);
    });

    it('changes nothing when the same posts come again', async () => {
      const page = [postTx(1, 'a #topic'), postTx(2, 'hi', ['comment:1_v3'])];
      await pull(page);
      const before = await posts.find({ order: { id: 'ASC' } });

      // The parent last: saving it again would reset its comment count.
      await pull(page.reverse());

      expect(await posts.find({ order: { id: 'ASC' } })).toEqual(before);
      expect(await topicCounts()).toEqual({ topic: 1 });
    });

    it('skips calls it cannot store and keeps the rest of the page', async () => {
      const noArguments = postTx(1, 'x');
      noArguments.tx.arguments = [];

      await pull([
        noArguments,
        postTx(2, '   '),
        // Postgres refuses a NUL in text.
        postTx(3, 'bad \u0000 byte'),
        postTx(4, 'fine'),
      ]);

      expect(await storedIds()).toEqual(['4_v3']);
    });

    it('rides out a middleware outage', async () => {
      serve([postTx(1, 'one')]);
      for (let i = 0; i < 5; i++) {
        fetchMock.mockImplementationOnce(async () => respond({}, 502));
      }

      await service.pullLatestPostsForContracts();

      expect(await storedIds()).toEqual(['1_v3']);
    });

    it('keeps what it has when the middleware stays down, and completes next time', async () => {
      const pages = [[postTx(1, 'one')], [postTx(2, 'two')]];
      serve(...pages);
      const healthy = fetchMock.getMockImplementation();
      fetchMock.mockImplementation(async (url: string) =>
        url.includes('cursor') ? respond({}, 502) : healthy(url),
      );

      await service.pullLatestPostsForContracts();
      expect(await storedIds()).toEqual(['1_v3']);

      await pull(...pages);
      expect(await storedIds()).toEqual(['1_v3', '2_v3']);
    });

    it('runs once at a time', async () => {
      serve([postTx(1, 'one')]);
      const healthy = fetchMock.getMockImplementation();
      let release: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      fetchMock.mockImplementation(async (url: string) => {
        await gate;
        return healthy(url);
      });

      const running = service.pullLatestPostsForContracts();
      await service.pullLatestPostsForContracts();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      release();
      await running;
      expect(await storedIds()).toEqual(['1_v3']);
    });
  });

  describe('comments', () => {
    it('count towards every post above them', async () => {
      await pull([
        postTx(1, 'root'),
        postTx(2, 'reply', ['comment:1_v3']),
        postTx(3, 'reply to the reply', ['comment:2_v3']),
      ]);

      expect(await threadOf(1)).toEqual([null, 2]);
      expect(await threadOf(2)).toEqual(['1_v3', 1]);
      expect(await threadOf(3)).toEqual(['2_v3', 0]);
    });

    it.each(['comment:1', 'comment: 1 ', 'comment: 1_v3 '])(
      'find their parent when it is written as "%s"',
      async (reference) => {
        await pull([postTx(1, 'root'), postTx(2, 'reply', [reference])]);

        expect(await threadOf(2)).toEqual(['1_v3', 0]);
      },
    );

    it('become plain posts when they name no parent', async () => {
      await pull([postTx(1, 'reply to nothing', ['comment:'])]);

      expect(await threadOf(1)).toEqual([null, 0]);
    });

    it('are kept as plain posts until their parent is stored', async () => {
      const comment = postTx(2, 'early reply', ['comment:1_v3']);

      await pull([comment]);
      expect(await threadOf(2)).toEqual([null, 0]);

      await pull([postTx(1, 'late root'), comment]);
      expect(await threadOf(2)).toEqual(['1_v3', 0]);
      expect(await threadOf(1)).toEqual([null, 1]);
    });

    it('that name themselves as their parent stay plain posts', async () => {
      const page = [postTx(1, 'hello', ['comment:1_v3'])];

      await pull(page);
      await pull(page);

      expect(await threadOf(1)).toEqual([null, 0]);
    });

    it('that take the id of the post they answer become plain posts', async () => {
      await pull([postTx(7, 'from the lost fork')]);

      await pull([
        { ...postTx(7, 'final', ['comment:7_v3']), hash: 'th_final' },
      ]);

      expect(await stored(7)).toMatchObject({ tx_hash: 'th_final' });
      expect(await threadOf(7)).toEqual([null, 0]);
    });
  });

  describe('topics', () => {
    it('are shared by posts, whatever the case of the hashtag', async () => {
      await pull([
        postTx(1, '#alpha and #beta'),
        postTx(2, '#ALPHA'),
        postTx(3, 'nothing'),
      ]);

      expect(await topicCounts()).toEqual({ alpha: 2, beta: 1 });
    });

    it('that already exist keep their details', async () => {
      await topics.save({ name: 'alpha', description: 'The first letter' });

      await pull([postTx(1, '#alpha')]);

      expect(await topics.find()).toEqual([
        expect.objectContaining({
          name: 'alpha',
          description: 'The first letter',
          post_count: 1,
        }),
      ]);
    });
  });

  it('is kept when its topics cannot be counted', async () => {
    const restore = await refuseWrites(db.dataSource, 'topics', 'UPDATE');
    try {
      await pull([postTx(1, '#alpha')]);
    } finally {
      await restore();
    }

    expect(await storedIds()).toEqual(['1_v3']);
  });

  describe('trending scores', () => {
    it('are refreshed for the tokens a post and its parent mention', async () => {
      await pull([
        postTx(1, 'about #ALPHA'),
        postTx(2, 'and #BETA', ['comment:1_v3']),
      ]);

      expect(queueTrending.mock.calls).toEqual([
        [['ALPHA']],
        [['BETA', 'ALPHA']],
      ]);
    });

    it('do not cost the post when they cannot be refreshed', async () => {
      queueTrending.mockRejectedValue(new Error('Redis unavailable'));

      await pull([postTx(1, 'about #ALPHA')]);

      expect(await storedIds()).toEqual(['1_v3']);
    });
  });

  describe('the orphan cleanup at boot', () => {
    const PARENT_FK = 'FK_test_parent';

    // The foreign key makes orphans impossible, so they need a table without it.
    beforeEach(async () => {
      const [{ name }] = await db.dataSource.query(
        `SELECT conname AS name FROM pg_constraint
          WHERE conrelid = 'posts'::regclass AND confrelid = 'posts'::regclass`,
      );
      await db.dataSource.query(`ALTER TABLE posts DROP CONSTRAINT "${name}"`);
    });
    afterEach(async () => {
      await db.dataSource.query('TRUNCATE posts CASCADE');
      await db.dataSource.query(
        `ALTER TABLE posts ADD CONSTRAINT "${PARENT_FK}" FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE`,
      );
    });

    const age = (id: number, interval: string) =>
      db.dataSource.query(
        `UPDATE posts SET created_at = NOW() - $2::interval WHERE id = $1`,
        [`${id}_v3`, interval],
      );

    it('detaches only comments whose parent had an hour to arrive, and recounts', async () => {
      await pull([
        postTx(1, 'root'),
        postTx(2, 'kept reply', ['comment:1_v3']),
        postTx(3, 'old orphan'),
        postTx(4, 'new orphan'),
      ]);
      await posts.update(['3_v3', '4_v3'], { post_id: '99_v3' });
      await posts.update('1_v3', { total_comments: 50 });
      await age(2, '2 hours');
      await age(3, '2 hours');
      await age(4, '10 minutes');
      serve([]);

      await service.sync();

      expect(await threadOf(1)).toEqual([null, 1]);
      expect(await threadOf(2)).toEqual(['1_v3', 0]);
      expect(await threadOf(3)).toEqual([null, 0]);
      expect(await threadOf(4)).toEqual(['99_v3', 0]);
    });

    it('detaches a post that is its own parent', async () => {
      await pull([postTx(1, 'hello', ['comment:1_v3'])]);
      await posts.update('1_v3', { post_id: '1_v3', total_comments: 1 });
      await age(1, '2 hours');

      await service.sync();

      expect(await threadOf(1)).toEqual([null, 0]);
    });

    it('does not fail the boot when it cannot run', async () => {
      await db.dataSource.query(
        'ALTER TABLE posts RENAME COLUMN total_comments TO hidden_away',
      );
      try {
        await expect(service.fixOrphanedComments()).resolves.toBeUndefined();
      } finally {
        await db.dataSource.query(
          'ALTER TABLE posts RENAME COLUMN hidden_away TO total_comments',
        );
      }
    });
  });

  it('attaches tips stored before their post at boot', async () => {
    const tips = db.dataSource.getRepository(Tip);
    await db.dataSource.query(
      'INSERT INTO accounts (address) VALUES ($1), ($2)',
      [AUTHOR, 'ak_other'],
    );
    const tip = (tx_hash: string, receiver: string, type: string) => ({
      tx_hash,
      type,
      amount: '1',
      sender: { address: 'ak_other' },
      receiver: { address: receiver },
    });
    await tips.save([
      tip('th_for_post', AUTHOR, 'TIP_POST:1_v3'),
      tip('th_for_missing_post', AUTHOR, 'TIP_POST:2_v3'),
      tip('th_for_profile', AUTHOR, 'TIP_PROFILE'),
      tip('th_not_to_author', 'ak_other', 'TIP_POST:1_v3'),
    ]);
    serve([postTx(1, 'hello')]);

    await service.sync();

    const attached = await tips.find({
      where: { post: { id: '1_v3' } },
    });
    expect(attached.map(({ tx_hash }) => tx_hash)).toEqual(['th_for_post']);
  });

  describe('a transaction handed over directly', () => {
    const live = (contractId?: string) =>
      ({
        hash: 'th_live',
        microTime: POSTED_AT,
        tx: {
          callerId: AUTHOR,
          contractId,
          function: 'post_without_tip',
          arguments: postTx(1, 'hello').tx.arguments,
          return: { type: 'int', value: 1 },
        },
      }) as any;

    it('is stored when it calls the post contract', async () => {
      expect(await service.handleLiveTransaction(live(CONTRACT))).toMatchObject(
        {
          success: true,
          post: { id: '1_v3' },
        },
      );
      expect(await storedIds()).toEqual(['1_v3']);
    });

    it.each([
      ['another contract', 'ct_other'],
      ['no contract', undefined],
    ])('is skipped when it calls %s', async (_label, contractId) => {
      expect(
        await service.handleLiveTransaction(live(contractId)),
      ).toMatchObject({ success: false, skipped: true });
      await service.saveTransaction(live(contractId));
      expect(await storedIds()).toEqual([]);
    });
  });
});
