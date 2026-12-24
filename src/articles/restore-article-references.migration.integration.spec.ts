import 'dotenv/config';
import { RestoreArticleReferences1798027200000 } from '@/migrations/1798027200000-RestoreArticleReferences';
import { Post } from '@/social/entities/post.entity';
import { Topic } from '@/social/entities/topic.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { Token } from '@/tokens/entities/token.entity';

const d = process.env.DB_HOST ? describe : describe.skip;

const ARTICLE =
  'ipfs:superhero:articles:bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
const COVER =
  'ipfs:superhero:images:bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const EDIT = 'article-edit:13132_v3';
const photo = (n: number) => `https://i.imgur.com/${n}.png`;

const list = (...values: unknown[]) =>
  values.map((value) => ({ type: 'string', value }));

d('RestoreArticleReferences migration (integration)', () => {
  let db: IsolatedDb;

  const store = (
    id: string,
    mediaArgument: unknown,
    media: string[],
    text = 'Title\n\nExcerpt',
  ) => {
    const tx_args: any[] = [
      { type: 'string', value: text },
      { type: 'list', value: mediaArgument },
    ];
    return db.dataSource.getRepository(Post).insert({
      id,
      tx_hash: `th_${id}`,
      tx_args,
      sender_address: 'ak_writer',
      contract_address: 'ct_posts',
      type: 'post',
      content: id,
      total_comments: 0,
      media,
    });
  };
  const migrate = async () => {
    const runner = db.dataSource.createQueryRunner();
    try {
      await new RestoreArticleReferences1798027200000().up(runner);
    } finally {
      await runner.release();
    }
  };
  const media = async (id: string) =>
    (await db.dataSource.getRepository(Post).findOneByOrFail({ id })).media;

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Post, Topic, Token],
      migrations: [],
    });
    await db.dataSource.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(() => db.dataSource.query('TRUNCATE posts CASCADE'));

  it.each<[string, { sent: unknown; before: string[]; after: string[] }]>([
    ['an article', { sent: list(ARTICLE), before: [], after: [ARTICLE] }],
    [
      'an article with a cover',
      {
        sent: list(ARTICLE, COVER),
        before: [COVER],
        after: [ARTICLE, COVER],
      },
    ],
    [
      'an edit',
      {
        sent: list(ARTICLE, COVER, EDIT),
        before: [COVER],
        after: [ARTICLE, COVER, EDIT],
      },
    ],
    ['an edit marker alone', { sent: list(EDIT), before: [], after: [EDIT] }],
    [
      'a reference between web images',
      {
        sent: list(photo(1), ARTICLE, photo(2)),
        before: [photo(1), photo(2)],
        after: [photo(1), ARTICLE, photo(2)],
      },
    ],
    [
      'a reference that pushes the sixth item out',
      {
        sent: list(...[1, 2, 3, 4].map(photo), ARTICLE, photo(5)),
        before: [1, 2, 3, 4, 5].map(photo),
        after: [...[1, 2, 3, 4].map(photo), ARTICLE],
      },
    ],
    [
      'a reference past the fifth item',
      {
        sent: list(...[1, 2, 3, 4, 5].map(photo), ARTICLE),
        before: [1, 2, 3, 4, 5].map(photo),
        after: [1, 2, 3, 4, 5].map(photo),
      },
    ],
    [
      'entries the parser refuses',
      {
        sent: list(
          'ipfs:superhero:articles:short',
          'https://x.example/page',
          ` ${EDIT}`,
          `${EDIT}\n`,
          5,
          ARTICLE,
        ),
        before: [],
        after: [ARTICLE],
      },
    ],
    ['no list of media', { sent: ARTICLE, before: [], after: [] }],
  ])(
    'stores what the parser stores now: %s',
    async (_, { sent, before, after }) => {
      await store('1_v3', sent, before);

      await migrate();

      expect(await media('1_v3')).toEqual(after);
    },
  );

  it('changes nothing when run again', async () => {
    await store('1_v3', list(ARTICLE, COVER), [COVER]);
    await migrate();
    const version = () =>
      db.dataSource.query('SELECT xmin::text, media FROM posts');
    const before = await version();

    await migrate();

    expect(await version()).toEqual(before);
  });

  it('leaves other posts alone', async () => {
    await store('1_v3', list(COVER), [photo(1)]);

    await migrate();

    expect(await media('1_v3')).toEqual([photo(1)]);
  });

  it.each([
    ['a typed \\u0000', 'How \\u0000 works'],
    ['a Windows path', 'Saved in C:\\udemy'],
    ['an emoji', 'Hello 😀'],
  ])('restores a post whose text holds %s', async (_, text) => {
    await store('1_v3', list(ARTICLE), [], text);

    await migrate();

    expect(await media('1_v3')).toEqual([ARTICLE]);
  });

  it.each([
    ['a null character', '\u0000'],
    ['a null character after a typed backslash', '\\\u0000'],
    ['the first half of a surrogate pair', '\ud83d'],
    ['the second half of a surrogate pair', '\ude00'],
  ])(
    'still restores the rest when one post holds %s',
    async (_, unreadable) => {
      const url = `https://x.example/${unreadable}.png`;
      await store('1_v3', list(ARTICLE, url), [url]);
      await store('2_v3', list(ARTICLE), []);

      await migrate();

      expect(await media('1_v3')).toEqual([url]);
      expect(await media('2_v3')).toEqual([ARTICLE]);
    },
  );
});
