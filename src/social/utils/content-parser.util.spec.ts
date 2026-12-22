import { TopicParamPipe } from '@/common/validation/request-validation';
import {
  extractMedia,
  extractTopics,
  extractTrendMentions,
  isValidMediaUrl,
  parsePostContent,
  sanitizeContent,
  validatePostContent,
} from './content-parser.util';

const numbered = (count: number, make: (n: number) => string) =>
  Array.from({ length: count }, (_, index) => make(index + 1));
const mediaArguments = (...values: unknown[]) =>
  values.map((value) => ({ type: 'string', value }));

describe('parsePostContent', () => {
  it('reads the text, topics, token mentions and media of a post', () => {
    expect(
      parsePostContent(
        '  Hello #CamelCase\r\n\r\n\r\n#test  ',
        mediaArguments('https://example.com/image.jpg', 'comment:4_v3'),
      ),
    ).toEqual({
      content: 'Hello #CamelCase\n\n#test',
      topics: ['CAMEL-CASE', 'TEST'],
      trendMentions: ['CAMELCASE', 'TEST'],
      media: ['https://example.com/image.jpg'],
    });
  });

  it('reads an empty post', () => {
    expect(parsePostContent('')).toEqual({
      content: '',
      topics: [],
      trendMentions: [],
      media: [],
    });
  });

  it('keeps 10 topics, 10 mentions and 5 media items by default', () => {
    const result = parsePostContent(
      numbered(12, (n) => `#tag${n}`).join(' '),
      mediaArguments(...numbered(7, (n) => `https://example.com/${n}.png`)),
    );

    expect(result.topics).toEqual(numbered(10, (n) => `TAG${n}`));
    expect(result.trendMentions).toEqual(numbered(10, (n) => `TAG${n}`));
    expect(result.media).toEqual(
      numbered(5, (n) => `https://example.com/${n}.png`),
    );
  });

  it('takes other limits, and can leave the text as it is', () => {
    expect(
      parsePostContent(
        ' #one #two #three ',
        mediaArguments('https://a.test/1.png', 'https://a.test/2.png'),
        { maxTopics: 2, maxMediaItems: 1, sanitizeContent: false },
      ),
    ).toEqual({
      content: ' #one #two #three ',
      topics: ['ONE', 'TWO'],
      trendMentions: ['ONE', 'TWO'],
      media: ['https://a.test/1.png'],
    });
  });
});

describe('extractTopics', () => {
  it.each([
    ['upper-cases them', '#awesome #UPPER', ['AWESOME', 'UPPER']],
    ['splits camel case', '#CamelCase', ['CAMEL-CASE']],
    ['keeps digits and underscores', '#valid_tag #123', ['VALID_TAG', '123']],
    ['ignores a lone #', '# and #', []],
    ['keeps the first of each', '#a1 #b2 #A1 #c3 #b2', ['A1', 'B2', 'C3']],
    ['finds one inside unspaced Chinese', '我喜欢#汉字', ['汉字']],
    ['ends one at Chinese punctuation', '看看#汉字，很好', ['汉字']],
    ['runs on without a delimiter', '看看#汉字和吧', ['汉字和吧']],
    ['runs on in ASCII as well', 'buy #WORDSfoo now', ['WORDSFOO']],
    ['drops a trailing 。', '#汉字。 ok', ['汉字']],
    ['drops a trailing ؟', '#مرحبا؟ ok', ['مرحبا']],
    ['drops a trailing !', '#hello! ok', ['HELLO']],
  ])('%s', (_label, content, topics) => {
    expect(extractTopics(content)).toEqual(topics);
  });

  it('counts a repeated topic once towards the limit', () => {
    expect(extractTopics('#gm #GM #gm #aeternity #ok', 2)).toEqual([
      'GM',
      'AETERNITY',
    ]);
  });

  it('drops topics longer than 50 characters', () => {
    const longest = 'A'.repeat(50);

    expect(extractTopics(`#${longest} #${longest}A #ok`)).toEqual([
      longest,
      'OK',
    ]);
  });

  it('only names topics that GET /topics/name/:name accepts', () => {
    const pipe = new TopicParamPipe();
    const topics = extractTopics(
      '#汉字。 #مرحبا؟ #ПРИВЕТ! #hello! #CamelCase #valid_tag #a.b #x- #-lead #_lead',
      20,
    );

    expect(topics).toEqual([
      '汉字',
      'مرحبا',
      'ПРИВЕТ',
      'HELLO',
      'CAMEL-CASE',
      'VALID_TAG',
      'A.B',
      'X',
    ]);
    for (const topic of topics) {
      expect(pipe.transform(topic, { data: 'name' } as any)).toBe(topic);
    }
  });
});

describe('extractTrendMentions', () => {
  it.each([
    ['needs the #', 'alpha #alpha plain', ['ALPHA']],
    ['keeps the first of each, in any case', '#b #a #B #A', ['B', 'A']],
    [
      'does not split camel case',
      '#MyToken #my-token',
      ['MYTOKEN', 'MY-TOKEN'],
    ],
    ['reads Chinese symbols', 'buying #汉字 today', ['汉字']],
    ['reads Arabic symbols', 'buying #مرحبا today', ['مرحبا']],
    // The RUSSIAN collection stores А-Я, so a lowercase hashtag must fold.
    ['upper-cases Cyrillic', 'держим #привет и #ёлка', ['ПРИВЕТ', 'ЁЛКА']],
    ['mixes scripts', '#WORDS-1 for #汉字', ['WORDS-1', '汉字']],
  ])('%s', (_label, content, mentions) => {
    expect(extractTrendMentions(content)).toEqual(mentions);
  });

  it('stops at the limit', () => {
    expect(extractTrendMentions('#a #a #b #c', 2)).toEqual(['A', 'B']);
  });

  it.each(['我喜欢#汉字', '看看#汉字，很好', '看看#汉字和吧', 'buy #WORDSfoo'])(
    'finds the same hashtags as extractTopics in %s',
    (content) => {
      expect(extractTrendMentions(content)).toEqual(extractTopics(content));
    },
  );
});

describe('sanitizeContent', () => {
  it.each([
    ['trims', '  Hello  ', 'Hello'],
    ['normalises line endings', 'a\r\nb', 'a\nb'],
    ['allows one blank line at most', 'a\n\n\n\nb\n\nc', 'a\n\nb\n\nc'],
    ['cuts at 5000 characters', 'a'.repeat(5001), 'a'.repeat(5000)],
  ])('%s', (_label, content, sanitized) => {
    expect(sanitizeContent(content)).toBe(sanitized);
  });
});

describe('isValidMediaUrl', () => {
  const imageRef = `ipfs:superhero:images:bafy${'a'.repeat(55)}`;
  const articleRef = `ipfs:superhero:articles:bafy${'b'.repeat(55)}`;

  it.each([
    ...['jpg', 'jpeg', 'png', 'gif', 'webp', 'mp4', 'webm', 'mov'].map(
      (extension) => `https://example.com/file.${extension}`,
    ),
    'http://example.com/PHOTO.JPG',
    'https://example.com/image.png?width=200#top',
    'https://imgur.com/gallery/abc123',
    'https://i.imgur.com/abc123',
    'https://giphy.com/gifs/abc123',
    'https://www.youtube.com/watch?v=abc123',
    'https://vimeo.com/123456789',
    imageRef,
    `${imageRef}-preview`,
    articleRef,
    'article-edit:12_v3',
  ])('accepts %s', (url) => {
    expect(isValidMediaUrl(url)).toBe(true);
  });

  it.each([
    '',
    'not-a-url',
    'https://',
    'https://example.com/document.pdf',
    'https://example.com/page?image=.jpg',
    'https://notimgur.com/gallery/abc123',
    'https://imgur.com.evil.test/gallery/abc123',
    'ftp://example.com/image.jpg',
    'file:///local/image.jpg',
    'data:image/png;base64,abc',
    'javascript:alert(1)//.jpg',
    `${imageRef}/image.webp`,
    `${imageRef}?url=https://bad.example`,
    'ipfs:superhero:images:bad',
    `${articleRef}/article.md`,
    'ipfs:superhero:articles:bad',
    'article-edit:12',
    'article-edit:12_v3 ',
  ])('rejects "%s"', (url) => {
    expect(isValidMediaUrl(url)).toBe(false);
  });
});

describe('extractMedia', () => {
  it('keeps the usable values, in order, and skips anything else', () => {
    expect(
      extractMedia([
        ...mediaArguments('https://a.test/1.png', 'comment:4_v3', null, 5, {}),
        null,
        ...mediaArguments('https://a.test/2.png'),
      ]),
    ).toEqual(['https://a.test/1.png', 'https://a.test/2.png']);
  });
});

// Transactions are untyped: a contract call can carry any argument.
describe.each([null, undefined, 123, {}])('given %p for text', (value: any) => {
  it('finds nothing', () => {
    expect(extractTopics(value)).toEqual([]);
    expect(extractTrendMentions(value)).toEqual([]);
    expect(extractMedia(value)).toEqual([]);
    expect(sanitizeContent(value)).toBe('');
    expect(isValidMediaUrl(value)).toBe(false);
    expect(validatePostContent(value)).toBeNull();
  });
});

describe('validatePostContent', () => {
  const image = mediaArguments('https://example.com/image.jpg');

  it.each([
    ['text', 'hello', [], 'hello'],
    ['an image without a caption', '', image, ''],
    ['an image with a blank caption', '  ', image, '  '],
    ['neither text nor media', '', [], null],
    ['blank text', ' \n ', [], null],
    ['blank text and no usable media', ' ', mediaArguments('hidden'), null],
  ])('given %s', (_label, content, media, expected) => {
    expect(validatePostContent(content, media)).toBe(expected);
  });
});
