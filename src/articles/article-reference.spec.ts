import {
  articleMedia,
  articleReference,
  markdownImages,
  parseArticleEdit,
  parseArticleReference,
} from './article-reference';

const cid = (c: string) => `bafy${c.repeat(55)}`;
const image = (c: string, preview = false) =>
  `ipfs:superhero:images:${cid(c)}${preview ? '-preview' : ''}`;

describe('article references', () => {
  it('parses only exact article references and edit markers', () => {
    expect(parseArticleReference(articleReference(cid('a')))).toBe(cid('a'));
    for (const value of [
      `${articleReference(cid('a'))}/article.md`,
      `ipfs:superhero:images:${cid('a')}`,
      'ipfs:superhero:articles:bafybad',
      42,
    ])
      expect(parseArticleReference(value)).toBeUndefined();
    expect(parseArticleEdit('article-edit:12_v3')).toBe('12_v3');
    for (const value of ['article-edit:12', 'article-edit:x_v3', 'edit:1_v3'])
      expect(parseArticleEdit(value)).toBeUndefined();
  });

  it('reads the document, cover and edit target from post media in any order', () => {
    expect(
      articleMedia([
        'article-edit:7_v3',
        image('c', true),
        image('b'),
        articleReference(cid('a')),
      ]),
    ).toEqual({ cid: cid('a'), edits: '7_v3', cover: image('b') });
    expect(articleMedia(null)).toEqual({
      cid: undefined,
      edits: undefined,
      cover: null,
    });
  });

  it('lists the Superhero images a body uses and flags every other image source', () => {
    const body = [
      `![one](${image('a')})`,
      `![thumb](${image('b', true)} "title")`,
      `![again](${image('a')})`,
      '[a link](https://example.com/x.png)',
    ].join('\n\n');
    expect(markdownImages(body)).toEqual({
      cids: [cid('a'), cid('b')],
      invalid: [],
    });
    expect(
      markdownImages(
        '![x](https://tracker.example/p.gif)\n<img src="x">\n![y][ref]\n![z](data:image/png;base64,AA)',
      ).invalid,
    ).toEqual([
      'https://tracker.example/p.gif',
      'data:image/png;base64,AA',
      '<img>',
      '![…][…]',
    ]);
  });

  it('finds an image source between spaces and line breaks', () => {
    const { cids, invalid } = markdownImages(
      `![a]( \n ${image('a')} \n "title" \n )![b](  <${image('b')}>  )![c](  https://x.example/c.png  )`,
    );
    expect(cids).toEqual([cid('a'), cid('b')]);
    expect(invalid).toEqual(['https://x.example/c.png']);
  });

  it.each([
    ['unclosed images', '![a]('.repeat(20_000)],
    ['spaces before a broken source', `![](${' '.repeat(99_000)}x`],
    ['line breaks before a broken source', `![](${'\n'.repeat(99_000)}x`],
    ['spaces after a source', `![](x${' '.repeat(99_000)}x`],
    ['spaces after a title', `![](x "t"${' '.repeat(99_000)}x`],
  ])('scans a full-size body of %s in linear time', (_name, body) => {
    const started = performance.now();
    markdownImages(body);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
