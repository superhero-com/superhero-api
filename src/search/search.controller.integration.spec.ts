import 'dotenv/config';
import { Post } from '@/social/entities/post.entity';
import { Topic } from '@/social/entities/topic.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { Token } from '@/tokens/entities/token.entity';
import { SearchController } from './search.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const ARTICLE = `ipfs:superhero:articles:bafy${'a'.repeat(55)}`;

d('GET /search posts (integration)', () => {
  let db: IsolatedDb;

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Post, Topic, Token],
      migrations: [],
    });
    await db.dataSource.synchronize();
    await db.dataSource.getRepository(Post).insert(
      [
        { id: '3_v3', content: 'gm, second post' },
        { id: '4_v3', content: 'First title', media: [ARTICLE] },
        {
          id: '5_v3',
          content: 'Second title',
          media: [ARTICLE, 'article-edit:4_v3'],
        },
        { id: '6_v3', content: 'a hidden second post', is_hidden: true },
        {
          id: '7_v3',
          content: 'Withdrawn title',
          media: [ARTICLE, 'article-edit:4_v3'],
          is_hidden: true,
        },
        {
          id: '8_v3',
          content: 'Forged title',
          media: [ARTICLE, 'article-edit:4_v3'],
          sender_address: 'ak_other',
        },
        {
          id: '9_v3',
          content: 'A moderated article',
          media: [ARTICLE],
          is_hidden: true,
        },
        {
          id: '10_v3',
          content: 'A moderated article, edited',
          media: [ARTICLE, 'article-edit:9_v3'],
        },
      ].map((post, minute) => ({
        media: [],
        sender_address: 'ak_writer',
        ...post,
        tx_hash: `th_${post.id}`,
        tx_args: [],
        contract_address: 'ct_posts',
        type: 'post',
        total_comments: 0,
        created_at: new Date(Date.UTC(2026, 0, 1, 0, minute)),
      })),
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  const search = async (term: string) => {
    const none = {
      leftJoin: () => none,
      where: () => none,
      andWhere: () => none,
      orderBy: () => none,
      addOrderBy: () => none,
      limit: () => none,
      getMany: async () => [],
    };
    const controller = new SearchController(
      { createQueryBuilder: () => none, manager: {} } as any,
      db.dataSource.getRepository(Post),
      { searchByNameOrAddress: async () => [] } as any,
    );

    return (await controller.search(term)).posts;
  };

  it.each([
    ['title', ['4_v3']],
    ['second', ['4_v3', '3_v3']],
  ])('finds an edited article once by "%s"', async (term, expected) => {
    const posts = await search(term);

    expect(posts.map((post) => post.id)).toEqual(expected);
    expect(posts[0]).toMatchObject({ article: { title: 'Second title' } });
  });

  it.each([
    ['a hidden edit', 'withdrawn'],
    ["another writer's edit", 'forged'],
    ['a hidden article or its edit', 'moderated'],
  ])('does not find %s', async (_, term) => {
    expect(await search(term)).toEqual([]);
  });
});
