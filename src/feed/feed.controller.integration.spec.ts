import 'dotenv/config';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { SOCIAL_ENTITIES } from '@/test/harness/social-plugins';
import { Post } from '@/social/entities/post.entity';
import { Token } from '@/tokens/entities/token.entity';
import { Transaction } from '@/transactions/entities/transaction.entity';
import { FeedController } from './feed.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const ARTICLE = `ipfs:superhero:articles:bafy${'a'.repeat(55)}`;

d('GET /feed (integration)', () => {
  let db: IsolatedDb;

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: SOCIAL_ENTITIES,
      migrations: [],
    });
    await db.dataSource.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  it('shows an edited article once, on every page', async () => {
    const posts = [
      { id: '3_v3', media: [] },
      { id: '4_v3', media: [ARTICLE] },
      { id: '5_v3', media: [ARTICLE, 'article-edit:4_v3'] },
      // Not an edit marker, only text that looks like one.
      { id: '6_v3', media: ['https://x.example/article-edit:4_v3.png'] },
    ];
    await db.dataSource.getRepository(Post).insert(
      posts.map((post, minute) => ({
        ...post,
        tx_hash: `th_${post.id}`,
        tx_args: [],
        sender_address: 'ak_writer',
        contract_address: 'ct_posts',
        type: 'post',
        content: post.id,
        total_comments: 0,
        created_at: new Date(Date.UTC(2026, 0, 1, 0, minute)),
      })),
    );
    const controller = new FeedController(
      db.dataSource.getRepository(Post),
      db.dataSource.getRepository(Token),
      db.dataSource.getRepository(Transaction),
      {} as any,
    );

    const seen: string[] = [];
    let cursor: string | null | undefined;
    do {
      const page = await controller.getFeed('latest', cursor ?? undefined, 1);
      seen.push(...page.items.map((item) => (item.data as Post).id));
      cursor = page.next_cursor;
    } while (cursor);

    expect(seen).toEqual(['6_v3', '4_v3', '3_v3']);
  });
});
