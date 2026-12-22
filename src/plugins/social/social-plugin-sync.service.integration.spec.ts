import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import {
  POST_CONTRACTS,
  POST_SYNC_VERSION,
} from '@/social/config/post-contracts.config';
import { Post } from '@/social/entities/post.entity';
import { Topic } from '@/social/entities/topic.entity';
import {
  createIsolatedDatabase,
  IsolatedDb,
  refuseCommits,
  refuseWrites,
  slowWrites,
} from '@/test/harness/db';
import {
  accountAddress,
  createSocialPlugins,
  postTx,
  SOCIAL_ENTITIES,
} from '@/test/harness/social-plugins';
import { SyncDirectionEnum } from '../plugin.interface';
import { POST_COMMENT_CREATED_EVENT, POST_MENTION_EVENT } from './events';

const d = process.env.DB_HOST ? describe : describe.skip;

const { Live, Backward, Reorg } = SyncDirectionEnum;
const [alice, bob, carol] = [1, 2, 3].map(accountAddress);
const IMAGE = 'https://example.com/cat.png';

/** Everything is real but the trending queue. */
d('SocialPluginSyncService (integration)', () => {
  let db: IsolatedDb;
  let posts: Repository<Post>;
  let topics: Repository<Topic>;
  let plugins: ReturnType<typeof createSocialPlugins>;
  let told: [string, unknown][];

  /** Indexes a batch and returns the hashes that will be retried. */
  const index = async (txs: Tx[], direction = Live) => {
    const { failed } = await plugins.social.processBatch(txs, direction);
    return failed.map(({ tx }) => tx.hash);
  };
  const stored = (id: number) =>
    posts.findOne({ where: { id: `${id}_v3` }, relations: { topics: true } });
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
    await db.dataSource.query('TRUNCATE posts, topics, post_topics CASCADE');
    plugins = createSocialPlugins(db.dataSource);
    told = [];
    plugins.events.onAny((name, payload) => told.push([String(name), payload]));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('a post', () => {
    it('is stored with everything the transaction says', async () => {
      const tx = postTx(7, alice, '  Buy #MyToken, it is great!  ', [IMAGE]);

      expect(await index([tx])).toEqual([]);

      expect(await stored(7)).toEqual({
        id: '7_v3',
        slug: 'buy-mytoken-it-is-great-7',
        type: 'post_without_tip',
        tx_hash: tx.hash,
        tx_args: tx.raw.arguments,
        sender_address: alice,
        contract_address: POST_CONTRACTS[0].contractAddress,
        content: 'Buy #MyToken, it is great!',
        language: 'en',
        token_mentions: ['MYTOKEN'],
        topics: [
          expect.objectContaining({
            name: 'my-token',
            post_count: 1,
            version: POST_SYNC_VERSION,
          }),
        ],
        media: [IMAGE],
        post_id: null,
        total_comments: 0,
        is_hidden: false,
        version: POST_SYNC_VERSION,
        created_at: new Date(Number(tx.micro_time)),
      });
    });

    it('may be an image without a caption', async () => {
      await index([postTx(1, alice, '', [IMAGE])]);

      expect(await stored(1)).toMatchObject({ content: '', media: [IMAGE] });
    });

    it.each([
      ['hidden', true],
      ['https://example.com/hidden-valley.gif', false],
    ])('with "%s" attached is hidden: %s', async (argument, hidden) => {
      await index([postTx(1, alice, 'hello', [argument])]);

      expect(await stored(1)).toMatchObject({ is_hidden: hidden });
    });

    it('is stored once when the indexers deliver it together', async () => {
      const tx = postTx(1, alice, `hi [account:${bob}] #topic`);
      // Hold back every insert until all three deliveries have started.
      const gate = db.dataSource.createQueryRunner();
      await gate.startTransaction();
      await gate.query('LOCK TABLE posts IN SHARE MODE');

      const runs = Promise.all([index([tx]), index([tx]), index([tx])]);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await gate.commitTransaction();
      await gate.release();

      const failed = await runs;
      expect(failed).toEqual([[], [], []]);
      expect(await posts.count()).toBe(1);
      expect(await topicCounts()).toEqual({ topic: 1 });
      expect(told).toHaveLength(1);
    });

    it('does not wait for another post', async () => {
      await index([postTx(1, alice, '#busy')]);
      // Hold back the next post to count towards this topic.
      const gate = db.dataSource.createQueryRunner();
      await gate.startTransaction();
      await gate.query('SELECT FROM topics FOR UPDATE');

      const held = index([postTx(2, alice, '#busy too')]);
      try {
        const outcome = await Promise.race([
          held.then(() => 'not held'),
          index([postTx(3, bob, 'hello')]).then(() => 'stored'),
          new Promise((resolve) => setTimeout(resolve, 2_000, 'waiting')),
        ]);
        expect(outcome).toBe('stored');
      } finally {
        await gate.rollbackTransaction();
        await gate.release();
        await held;
      }
    });

    it('is not retried when there is nothing to store', async () => {
      const elsewhere = postTx(1, alice, 'hello');
      elsewhere.contract_id = 'ct_other';
      const noList = postTx(2, alice, 'hello');
      noList.raw.arguments.pop();

      expect(await index([elsewhere, noList, postTx(3, alice, '   ')])).toEqual(
        [],
      );
      expect(await posts.count()).toBe(0);
    });

    it('is retried when it could not be stored, without holding up the batch', async () => {
      const refused = postTx(1, alice, `one [account:${bob}]`);
      // Postgres refuses a NUL in text.
      refused.raw.arguments[0].value += ' \u0000';

      expect(await index([refused, postTx(2, alice, 'two')])).toEqual([
        refused.hash,
      ]);
      expect((await posts.find()).map(({ id }) => id)).toEqual(['2_v3']);
      expect(told).toEqual([]);
    });

    it('is retried when its commit fails, and nobody is told about it', async () => {
      const tx = postTx(1, alice, `hi [account:${bob}]`);
      const restore = await refuseCommits(db.dataSource, 'posts');
      try {
        expect(await index([tx])).toEqual([tx.hash]);
      } finally {
        await restore();
      }

      expect(await posts.count()).toBe(0);
      expect(told).toEqual([]);
    });

    it('is stored even when its trending refresh fails', async () => {
      plugins.queueTrending.mockRejectedValue(new Error('Redis unavailable'));

      expect(await index([postTx(1, alice, 'about #ALPHA')])).toEqual([]);

      expect(plugins.queueTrending).toHaveBeenCalledWith(['ALPHA']);
      expect(await posts.count()).toBe(1);
    });
  });

  describe('a post whose id changed in a fork', () => {
    let logged: jest.SpyInstance;
    beforeEach(() => {
      logged = jest.spyOn(Logger.prototype, 'error');
    });

    it('keeps its stored id and is reported', async () => {
      await index([postTx(7, alice, 'hello')]);

      await index([{ ...postTx(8, alice, 'hello'), hash: 'th_post7' }]);

      expect((await posts.find()).map(({ id }) => id)).toEqual(['7_v3']);
      expect(logged).toHaveBeenCalledWith(
        'Stored post id differs from the chain result',
        { txHash: 'th_post7', storedId: '7_v3', computedId: '8_v3' },
      );
    });

    it('takes the id from the post that held it, and is reported', async () => {
      await index([postTx(7, alice, 'from the lost fork')]);

      await index([{ ...postTx(7, bob, 'final'), hash: 'th_final' }]);

      expect(await stored(7)).toMatchObject({
        tx_hash: 'th_final',
        content: 'final',
      });
      expect(logged).toHaveBeenCalledWith(
        'Post id already belongs to another transaction',
        {
          txHash: 'th_final',
          postId: '7_v3',
          overwrittenTxHash: 'th_post7',
        },
      );
    });

    it('takes the id from the post it answers without answering itself', async () => {
      await index([postTx(7, alice, 'from the lost fork')]);
      const reply = {
        ...postTx(7, bob, 'final', ['comment:7_v3']),
        hash: 'th_final',
      };

      expect(await index([reply])).toEqual([]);

      expect(await stored(7)).toMatchObject({ tx_hash: 'th_final' });
      expect(await threadOf(7)).toEqual([null, 0]);
      expect(told).toEqual([]);
    });
  });

  describe('a comment', () => {
    it('counts towards every post above it and tells the author it answers', async () => {
      await index([
        postTx(1, alice, 'root'),
        postTx(2, bob, 'reply', ['comment:1_v3']),
        postTx(3, carol, 'reply to the reply', ['comment:2_v3']),
      ]);

      expect(await threadOf(1)).toEqual([null, 2]);
      expect(await threadOf(2)).toEqual(['1_v3', 1]);
      expect(await threadOf(3)).toEqual(['2_v3', 0]);
      expect(told).toEqual([
        [
          POST_COMMENT_CREATED_EVENT,
          {
            commenterAddress: bob,
            postAuthorAddress: alice,
            parentPostId: '1_v3',
            commentId: '2_v3',
            txHash: 'th_post2',
          },
        ],
        [
          POST_COMMENT_CREATED_EVENT,
          {
            commenterAddress: carol,
            postAuthorAddress: bob,
            parentPostId: '2_v3',
            commentId: '3_v3',
            txHash: 'th_post3',
          },
        ],
      ]);
    });

    it('tells the accounts it tags, but not twice the one it answers', async () => {
      await index([postTx(1, alice, 'root')]);

      await index([
        postTx(
          2,
          bob,
          `[account:${alice}] [account:${bob}] [account:${carol}]`,
          ['comment:1_v3'],
        ),
      ]);

      expect(told.map(([name]) => name)).toEqual([
        POST_COMMENT_CREATED_EVENT,
        POST_MENTION_EVENT,
      ]);
      expect(told[1][1]).toEqual({
        authorAddress: bob,
        mentionedAddresses: [carol],
        postId: '2_v3',
        txHash: 'th_post2',
      });
    });

    it('is a plain post until its parent is stored', async () => {
      const comment = postTx(2, bob, 'early reply', ['comment:1_v3']);

      await index([comment]);
      expect(await threadOf(2)).toEqual([null, 0]);
      expect(told).toEqual([]);

      await index([postTx(1, alice, 'late root'), comment]);
      expect(await threadOf(2)).toEqual(['1_v3', 0]);
      expect(await threadOf(1)).toEqual([null, 1]);
      expect(told).toEqual([
        [
          POST_COMMENT_CREATED_EVENT,
          expect.objectContaining({ postAuthorAddress: alice }),
        ],
      ]);
    });

    it('is retried when its parent cannot be looked up', async () => {
      const comment = postTx(2, bob, 'reply', ['comment:1_v3']);
      await index([postTx(1, alice, 'root')]);
      // Only the parent lookup builds its query this way.
      const lookup = jest
        .spyOn(posts, 'createQueryBuilder')
        .mockImplementation(() => {
          throw new Error('connection terminated');
        });
      expect(await index([comment])).toEqual([comment.hash]);
      expect(lookup).toHaveBeenCalled();
      lookup.mockRestore();
      expect(await stored(2)).toBeNull();
      expect(told).toEqual([]);

      expect(await index([comment], Backward)).toEqual([]);

      expect(await threadOf(2)).toEqual(['1_v3', 0]);
      expect(await threadOf(1)).toEqual([null, 1]);
    });

    it('is retried when it cannot be moved under its parent', async () => {
      const comment = postTx(2, bob, 'early reply', ['comment:1_v3']);
      await index([comment, postTx(1, alice, 'late root')]);
      const restore = await refuseWrites(db.dataSource, 'posts', 'UPDATE');
      try {
        expect(await index([comment])).toEqual([comment.hash]);
      } finally {
        await restore();
      }
      expect(await threadOf(2)).toEqual([null, 0]);
      expect(told).toEqual([]);

      expect(await index([comment], Backward)).toEqual([]);

      expect(await threadOf(2)).toEqual(['1_v3', 0]);
      expect(await threadOf(1)).toEqual([null, 1]);
    });

    it('that names itself as its parent stays a plain post', async () => {
      const tx = postTx(1, alice, 'hello', ['comment:1_v3']);

      await index([tx]);
      await index([tx]);

      expect(await threadOf(1)).toEqual([null, 0]);
    });

    it.each([Backward, Reorg])(
      'tells nobody during a %s sync',
      async (direction) => {
        await index(
          [
            postTx(1, alice, 'root'),
            postTx(2, bob, `[account:${carol}]`, ['comment:1_v3']),
          ],
          direction,
        );

        expect(await threadOf(1)).toEqual([null, 1]);
        expect(told).toEqual([]);
      },
    );

    it('refreshes trending for its own tokens and those of its parent', async () => {
      await index([
        postTx(1, alice, 'about #ALPHA'),
        postTx(2, bob, 'and #BETA', ['comment:1_v3']),
      ]);

      expect(plugins.queueTrending.mock.calls).toEqual([
        [['ALPHA']],
        [['BETA', 'ALPHA']],
      ]);
    });

    it('refreshes its parent once that is stored', async () => {
      const comment = postTx(2, bob, 'and #BETA', ['comment:1_v3']);
      await index([comment]);
      await index([postTx(1, alice, 'about #ALPHA')]);
      plugins.queueTrending.mockClear();

      await index([comment]);

      expect(plugins.queueTrending.mock.calls).toEqual([[['BETA', 'ALPHA']]]);
    });
  });

  describe('topics', () => {
    it('are shared by posts, whatever the case of the hashtag', async () => {
      await index([
        postTx(1, alice, '#alpha and #beta'),
        postTx(2, bob, '#ALPHA #Alpha'),
      ]);

      expect(await topicCounts()).toEqual({ alpha: 2, beta: 1 });
    });

    it('that already exist keep their details', async () => {
      await topics.save({ name: 'alpha', description: 'The first letter' });

      await index([postTx(1, alice, '#alpha')]);

      expect(await topics.find()).toEqual([
        expect.objectContaining({
          name: 'alpha',
          description: 'The first letter',
          post_count: 1,
        }),
      ]);
    });

    it('count every post when many arrive at once', async () => {
      const restore = await slowWrites(db.dataSource, 'topics');
      try {
        const failed = await Promise.all(
          Array.from({ length: 6 }, (_, id) =>
            index([
              postTx(id + 1, alice, id % 2 ? '#alpha #beta' : '#beta #alpha'),
            ]),
          ),
        );
        expect(failed.flat()).toEqual([]);
        expect(await posts.count()).toBe(6);
        expect(await topicCounts()).toEqual({ alpha: 6, beta: 6 });
      } finally {
        await restore();
      }
    });

    it('are not written back with the count a post read before', async () => {
      await index([postTx(1, alice, '#alpha')]);
      const post = await stored(1);
      await topics.update(post.topics[0].id, { post_count: 5 });

      await posts.save({ ...post, content: 'edited' });

      expect(await topicCounts()).toEqual({ alpha: 5 });
    });

    it('do not cost the post when they cannot be counted', async () => {
      const restore = await refuseWrites(db.dataSource, 'topics', 'UPDATE');
      try {
        expect(await index([postTx(1, alice, '#alpha')])).toEqual([]);
      } finally {
        await restore();
      }

      expect((await stored(1)).topics).toEqual([
        expect.objectContaining({ name: 'alpha', post_count: 0 }),
      ]);
    });
  });
});
