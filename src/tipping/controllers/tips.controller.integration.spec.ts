import 'dotenv/config';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { Account } from '@/account/entities/account.entity';
import { Post } from '@/social/entities/post.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { accountAddress, SOCIAL_ENTITIES } from '@/test/harness/social-plugins';
import { Tip } from '../entities/tip.entity';
import { TipsController } from './tips.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const [alice, bob, carol] = [1, 2, 3].map(accountAddress);

d('/tips (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;

  const get = (path: string, status = 200) =>
    request(app.getHttpServer()).get(`/tips${path}`).expect(status);
  const hashes = async (query: string) =>
    (await get(`?${query}`)).body.items.map((tip: Tip) => tip.tx_hash);

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: SOCIAL_ENTITIES,
      migrations: [],
    });
    await db.dataSource.synchronize();
    const module = await Test.createTestingModule({
      controllers: [TipsController],
      providers: [Tip, Post].map((entity) => ({
        provide: getRepositoryToken(entity),
        useValue: db.dataSource.getRepository(entity),
      })),
    }).compile();
    app = module.createNestApplication();
    await app.init();

    await db.dataSource
      .getRepository(Account)
      .save([alice, bob, carol].map((address) => ({ address })));
    await db.dataSource.getRepository(Post).save({
      id: '1_v3',
      tx_hash: 'th_post',
      tx_args: [],
      sender_address: alice,
      contract_address: 'ct_posts',
      type: 'post',
      content: 'hello',
      total_comments: 0,
    });
    const tip = (
      tx_hash: string,
      minute: number,
      from: string,
      to: string,
      amount: string,
      postId?: string,
    ) => ({
      tx_hash,
      sender: { address: from },
      receiver: { address: to },
      amount,
      type: postId ? `TIP_POST:${postId}` : 'TIP_PROFILE',
      post: postId ? { id: postId } : null,
      created_at: new Date(2026, 0, 1, 0, minute),
    });
    await db.dataSource.getRepository(Tip).save([
      tip('th_profile', 10, bob, alice, '9.5'),
      tip('th_post_small', 20, bob, alice, '0.25', '1_v3'),
      tip('th_post_large', 30, carol, alice, '10', '1_v3'),
      tip('th_to_bob', 40, alice, bob, '3'),
      // Stored before tips to oneself were ignored.
      tip('th_self', 50, alice, alice, '100', '1_v3'),
    ]);
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.drop();
  }, 60_000);

  describe('GET /tips', () => {
    it('lists the newest first, with both accounts', async () => {
      const { body } = await get('');

      expect(body.items.map((tip: Tip) => tip.tx_hash)).toEqual([
        'th_self',
        'th_to_bob',
        'th_post_large',
        'th_post_small',
        'th_profile',
      ]);
      expect(body.items[1]).toMatchObject({
        amount: '3',
        type: 'TIP_PROFILE',
        sender: { address: alice },
        receiver: { address: bob },
      });
      expect(body.meta).toMatchObject({ totalItems: 5, itemsPerPage: 100 });
    });

    it.each([
      [`sender=${bob}`, ['th_post_small', 'th_profile']],
      [`receiver=${bob}`, ['th_to_bob']],
      ['post_id=1_v3', ['th_self', 'th_post_large', 'th_post_small']],
      ['type=TIP_PROFILE', ['th_to_bob', 'th_profile']],
      [`sender=${bob}&type=TIP_PROFILE&receiver=${alice}`, ['th_profile']],
      ['post_id=2_v3', []],
    ])('filters by %s', async (query, expected) => {
      expect(await hashes(query)).toEqual(expected);
    });

    it('orders amounts as numbers', async () => {
      const ascending = [
        'th_post_small',
        'th_to_bob',
        'th_profile',
        'th_post_large',
        'th_self',
      ];

      expect(await hashes('order_by=amount&order_direction=ASC')).toEqual(
        ascending,
      );
      expect(await hashes('order_by=amount')).toEqual(ascending.reverse());
    });

    it.each(['type', 'amount', 'created_at'])(
      'pages through equal values of %s without repeating or missing any',
      async (orderBy) => {
        const tips = db.dataSource.getRepository(Tip);
        // Inserted out of order: Postgres returns ties however it likes.
        const tied = Array.from({ length: 60 }, (_, i) => ({
          tx_hash: `th_tied_${(i * 37) % 60}`,
          sender: { address: bob },
          receiver: { address: carol },
          amount: '1',
          type: 'TIP_PROFILE',
          created_at: new Date(2026, 0, 2),
        }));
        await tips.insert(tied);
        try {
          const seen: string[] = [];
          for (let page = 1; page <= 12; page++) {
            seen.push(
              ...(await hashes(
                `receiver=${carol}&order_by=${orderBy}&limit=5&page=${page}`,
              )),
            );
          }

          expect([...seen].sort()).toEqual(
            tied.map(({ tx_hash }) => tx_hash).sort(),
          );
        } finally {
          await tips.delete(tied.map(({ tx_hash }) => tx_hash));
        }
      },
    );

    it.each([
      'page=0',
      'page=x',
      'limit=0',
      'limit=101',
      'order_by=sender_address',
      'order_direction=sideways',
      'sender=bob',
      'receiver=bob',
    ])('refuses %s', async (query) => {
      await get(`?${query}`, 400);
    });
  });

  describe('GET /tips/accounts/:address/summary', () => {
    it.each([
      ['both ways, without tips to itself', alice, '3', '19.75'],
      ['sent only', carol, '10', '0'],
      ['nothing', accountAddress(4), '0', '0'],
    ])('adds up %s', async (_label, address, sent, received) => {
      const { body } = await get(`/accounts/${address}/summary`);

      expect(body).toEqual({
        totalTipsSent: sent,
        totalTipsReceived: received,
      });
    });

    it('refuses what is not an address', async () => {
      await get('/accounts/bob/summary', 400);
    });
  });

  describe('GET /tips/posts/:postId/summary', () => {
    it("adds up a post's tips, without its author's own", async () => {
      expect((await get('/posts/1_v3/summary')).body).toEqual({
        totalTips: '10.25',
      });
    });

    it('does not know an unknown post', async () => {
      await get('/posts/2_v3/summary', 404);
    });
  });
});
