import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import {
  createIsolatedDatabase,
  holdCommits,
  IsolatedDb,
  refuseCommits,
  refuseWrites,
} from '@/test/harness/db';
import {
  accountAddress,
  createSocialPlugins,
  POSTED_AT,
  postTx,
  SOCIAL_ENTITIES,
  tipTx,
} from '@/test/harness/social-plugins';
import { Tip } from '@/tipping/entities/tip.entity';
import { SyncDirectionEnum } from '../plugin.interface';
import { POST_MENTION_EVENT } from '../social/events';
import { TIP_RECEIVED_EVENT } from './events';

const d = process.env.DB_HOST ? describe : describe.skip;

const { Live, Backward, Reorg } = SyncDirectionEnum;
const [author, fan, stranger] = [1, 2, 3].map(accountAddress);
const SHORT =
  'TIP_SHORT:ae_mainnet:ct_2AfnEfCSZCTEkxL5Yoi4Yfq6fF7YapHRaFKDJK3THMXMBspp5z:clip-1';

/** Everything is real but the trending queue and the Shorts lookup. */
d('SocialTippingPluginSyncService (integration)', () => {
  let db: IsolatedDb;
  let tips: Repository<Tip>;
  let plugins: ReturnType<typeof createSocialPlugins>;
  let told: unknown[];

  /** Indexes a batch and returns the hashes that will be retried. */
  const index = async (txs: Tx[], direction = Live) => {
    const { failed } = await plugins.tipping.processBatch(txs, direction);
    return failed.map(({ tx }) => tx.hash);
  };
  const publish = (...txs: Tx[]) => plugins.social.processBatch(txs, Backward);
  /** Each stored tip as `[hash, from, to, amount, post]`. */
  const stored = async () =>
    (
      await tips.find({
        relations: { sender: true, receiver: true, post: true },
        order: { tx_hash: 'ASC' },
      })
    ).map((tip) => [
      tip.tx_hash,
      tip.sender.address,
      tip.receiver.address,
      tip.amount,
      tip.post?.id ?? null,
    ]);

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      entities: SOCIAL_ENTITIES,
      migrations: [],
    });
    await db.dataSource.synchronize();
    tips = db.dataSource.getRepository(Tip);
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query(
      'TRUNCATE accounts, posts, topics, tips, txs CASCADE',
    );
    plugins = createSocialPlugins(db.dataSource);
    told = [];
    plugins.events.on(TIP_RECEIVED_EVENT, (payload) => told.push(payload));
  });

  describe('a tip on a post', () => {
    it('is stored for the post, and its author is told', async () => {
      await publish(postTx(1, author, 'hello'));

      // The middleware sends amounts as numbers.
      expect(
        await index([tipTx('th_tip', fan, author, 'TIP_POST:1_v3', 1.5e18)]),
      ).toEqual([]);

      expect(await stored()).toEqual([['th_tip', fan, author, '1.5', '1_v3']]);
      expect(told).toEqual([
        {
          senderAddress: fan,
          receiverAddress: author,
          amountAe: '1.5',
          amountAettos: '1500000000000000000',
          txHash: 'th_tip',
          postId: '1_v3',
        },
      ]);
    });

    it('refreshes trending for the tokens of the post and its parent', async () => {
      await publish(
        postTx(1, author, 'about #ALPHA'),
        postTx(2, author, 'and #BETA', ['comment:1_v3']),
      );
      plugins.queueTrending.mockClear();

      await index([tipTx('th_tip', fan, author, 'TIP_POST:2_v3')]);

      expect(plugins.queueTrending.mock.calls).toEqual([[['BETA', 'ALPHA']]]);
    });

    it('is kept when trending cannot be refreshed', async () => {
      await publish(postTx(1, author, 'about #ALPHA'));
      plugins.queueTrending.mockRejectedValue(new Error('Redis unavailable'));

      expect(
        await index([tipTx('th_tip', fan, author, 'TIP_POST:1_v3')]),
      ).toEqual([]);
      expect(await tips.count()).toBe(1);
    });

    it('is ignored when the author sends it', async () => {
      await publish(postTx(1, author, 'hello'));

      await index([tipTx('th_tip', author, author, 'TIP_POST:1_v3')]);

      expect(await stored()).toEqual([]);
      expect(told).toEqual([]);
    });

    it('does not count for the post unless it pays the author', async () => {
      await publish(postTx(1, author, 'hello'));

      await index([
        tipTx('th_to_self', fan, fan, 'TIP_POST:1_v3'),
        tipTx('th_to_stranger', fan, stranger, 'TIP_POST:1_v3'),
        tipTx('th_from_author', author, stranger, 'TIP_POST:1_v3'),
      ]);

      expect(await stored()).toEqual([
        ['th_from_author', author, stranger, '1', null],
        ['th_to_stranger', fan, stranger, '1', null],
      ]);
      expect(told).toEqual(
        [
          { senderAddress: fan, txHash: 'th_to_stranger' },
          { senderAddress: author, txHash: 'th_from_author' },
        ].map((tip) => ({
          ...tip,
          receiverAddress: stranger,
          amountAe: '1',
          amountAettos: '1000000000000000000',
        })),
      );
    });

    it('is told without the post when it cannot be linked, and linked by the retry', async () => {
      await publish(postTx(1, author, 'hello'));
      const tx = tipTx('th_tip', fan, author, 'TIP_POST:1_v3');
      const restore = await refuseWrites(db.dataSource, 'tips', 'UPDATE');
      try {
        expect(await index([tx])).toEqual(['th_tip']);
      } finally {
        await restore();
      }
      expect(await stored()).toEqual([['th_tip', fan, author, '1', null]]);

      expect(await index([tx], Backward)).toEqual([]);

      expect(await stored()).toEqual([['th_tip', fan, author, '1', '1_v3']]);
      expect(told).toEqual([
        {
          senderAddress: fan,
          receiverAddress: author,
          amountAe: '1',
          amountAettos: '1000000000000000000',
          txHash: 'th_tip',
        },
      ]);
    });

    it('counts for the post when it was indexed first', async () => {
      await index(
        [
          tipTx('th_early', fan, author, 'TIP_POST:1_v3'),
          tipTx('th_other_post', fan, author, 'TIP_POST:2_v3'),
          tipTx('th_to_stranger', fan, stranger, 'TIP_POST:1_v3'),
        ],
        Backward,
      );
      plugins.queueTrending.mockClear();

      await publish(postTx(1, author, 'about #ALPHA'));

      expect(await stored()).toEqual([
        ['th_early', fan, author, '1', '1_v3'],
        ['th_other_post', fan, author, '1', null],
        ['th_to_stranger', fan, stranger, '1', null],
      ]);
      expect(plugins.queueTrending).toHaveBeenCalledWith(['ALPHA']);
    });

    it('indexed first does not fail the post when it cannot be linked, and is linked by its replay', async () => {
      const tip = tipTx('th_early', fan, author, 'TIP_POST:1_v3');
      await index([tip], Backward);
      const mentioned: unknown[] = [];
      plugins.events.on(POST_MENTION_EVENT, (payload) =>
        mentioned.push(payload),
      );
      const restore = await refuseWrites(db.dataSource, 'tips', 'UPDATE');
      try {
        const post = postTx(1, author, `thanks [account:${stranger}]`);
        const { failed } = await plugins.social.processBatch([post], Live);
        expect(failed).toEqual([]);
      } finally {
        await restore();
      }
      expect(mentioned).toEqual([
        expect.objectContaining({ mentionedAddresses: [stranger] }),
      ]);
      expect(await stored()).toEqual([['th_early', fan, author, '1', null]]);

      expect(await index([tip], Backward)).toEqual([]);

      expect(await stored()).toEqual([['th_early', fan, author, '1', '1_v3']]);
    });

    it.each(['tips', 'posts'])(
      'counts for the post when the other is indexed while %s commit',
      async (table) => {
        const tip = () =>
          index([tipTx('th_tip', fan, author, 'TIP_POST:1_v3')]);
        const post = () => publish(postTx(1, author, 'hello'));
        const [first, second] = table === 'tips' ? [tip, post] : [post, tip];

        const commits = await holdCommits(db.dataSource, table);
        const running = first();
        try {
          await commits.reached();
          await second();
        } finally {
          await commits.release();
        }
        await running;

        expect(await stored()).toEqual([['th_tip', fan, author, '1', '1_v3']]);
      },
    );
  });

  describe('a tip on a profile', () => {
    it.each([
      'TIP_PROFILE',
      'TIP_PROFILE TIP_POST:1_v3',
      'TIP_POST',
      'TIP_POST:',
    ])('is stored for "%s" without a post', async (payload) => {
      await publish(postTx(1, author, 'hello'));

      expect(await index([tipTx('th_tip', fan, author, payload)])).toEqual([]);

      expect(await stored()).toEqual([['th_tip', fan, author, '1', null]]);
      expect(told).toEqual([
        expect.not.objectContaining({ postId: expect.anything() }),
      ]);
    });

    it('is ignored when sent to oneself', async () => {
      await index([tipTx('th_tip', fan, fan, 'TIP_PROFILE')]);

      expect(await stored()).toEqual([]);
      expect(told).toEqual([]);
    });
  });

  describe('a tip on a Short', () => {
    // A tip on a Short lives and dies with its indexed transaction.
    const indexed = async (tx: Tx) => {
      await db.dataSource.getRepository(Tx).insert({
        ...tx,
        block_hash: 'mh_block',
        micro_index: '0',
        signatures: [],
      } as any);
      return tx;
    };

    it('is dropped with its transaction', async () => {
      await index([await indexed(tipTx('th_tip', fan, author, SHORT))]);
      expect(await stored()).toEqual([['th_tip', fan, author, '1', null]]);
      expect(plugins.shortsTips.accepts).toHaveBeenCalledWith(SHORT, author);

      await db.dataSource.getRepository(Tx).delete('th_tip');
      expect(await stored()).toEqual([]);
    });

    it('is ignored when unconfirmed, empty, or not for that Short', async () => {
      const unconfirmed = tipTx('th_unconfirmed', fan, author, SHORT);
      unconfirmed.block_height = -1;
      await index([unconfirmed, tipTx('th_empty', fan, author, SHORT, '0')]);
      plugins.shortsTips.accepts.mockResolvedValue(false);
      await index([tipTx('th_refused', fan, author, SHORT)]);

      expect(await stored()).toEqual([]);
      expect(told).toEqual([]);
    });
  });

  it('ignores every other transaction', async () => {
    const plain = tipTx('th_plain', fan, author, '');
    const broken = tipTx('th_broken', fan, author, 'TIP_PROFILE');
    broken.raw.payload = 'ba_notbase64check';
    const call = tipTx('th_call', fan, author, 'TIP_PROFILE');
    call.type = 'ContractCallTx';

    expect(
      await index([
        plain,
        broken,
        call,
        tipTx('th_note', fan, author, 'thanks! TIP_PROFILE'),
      ]),
    ).toEqual([]);

    expect(await stored()).toEqual([]);
  });

  it('stores a tip once, however often it is indexed', async () => {
    const tx = tipTx('th_tip', fan, author, 'TIP_PROFILE');

    expect(await Promise.all([index([tx]), index([tx])])).toEqual([[], []]);
    await index([tx], Backward);

    expect(await stored()).toEqual([['th_tip', fan, author, '1', null]]);
  });

  it('dates a tip by its transaction, however late it is indexed', async () => {
    await index([tipTx('th_tip', fan, author, 'TIP_PROFILE')], Backward);

    expect(await tips.find()).toEqual([
      expect.objectContaining({ created_at: new Date(POSTED_AT) }),
    ]);
  });

  it.each([Backward, Reorg])(
    'stores tips of a %s sync without telling anyone',
    async (direction) => {
      await index([tipTx('th_tip', fan, author, 'TIP_PROFILE')], direction);

      expect(await tips.count()).toBe(1);
      expect(told).toEqual([]);
    },
  );

  it.each([
    ['write', refuseWrites],
    ['commit', refuseCommits],
  ])(
    'retries a tip it could not %s, and tells nobody about it',
    async (_step, refuse) => {
      const tx = tipTx('th_tip', fan, author, 'TIP_PROFILE');
      const restore = await refuse(db.dataSource, 'tips');
      try {
        expect(await index([tx])).toEqual(['th_tip']);
      } finally {
        await restore();
      }

      expect(await tips.count()).toBe(0);
      expect(told).toEqual([]);
    },
  );
});
