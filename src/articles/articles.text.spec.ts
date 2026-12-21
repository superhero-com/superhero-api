import {
  ARTICLE_BODY_MAX_BYTES,
  articleSignInMessage,
} from './articles.constants';
import {
  articleId,
  cleanText,
  excerptFromMarkdown,
  readingMinutes,
} from './articles.text';

describe('article text helpers', () => {
  it('builds the exact sign-in text the web client checks', () => {
    expect(
      articleSignInMessage(
        'https://superhero.com',
        'ak_x',
        'n'.repeat(48),
        Date.UTC(2026, 11, 21, 10, 0, 0),
      ),
    ).toBe(
      [
        'Superhero articles',
        'Origin: https://superhero.com',
        'Address: ak_x',
        `Nonce: ${'n'.repeat(48)}`,
        'Expires: 2026-12-21T10:00:00.000Z',
        'Allow saving, publishing and deleting your articles for 30 minutes. No tokens are transferred.',
      ].join('\n'),
    );
  });

  it('makes readable ids that match the client id pattern', () => {
    const id = articleId(
      'Ünïcode & Spaces: a very long title that keeps going and going on',
    );
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(id.startsWith('unicode-spaces-a-very-long-title')).toBe(true);
    expect(articleId('!!!')).toMatch(/^article-[a-z0-9_-]{8}$/);
    expect(articleId('Same')).not.toBe(articleId('Same'));
  });

  it('takes the first prose paragraph as the excerpt, without markup or html', () => {
    expect(
      excerptFromMarkdown(
        '# Title\n\n![img](https://x)\n\n<script>alert(1)</script>\n\nSome **bold** [text](https://a).',
      ),
    ).toBe('Some bold text.');
    expect(excerptFromMarkdown('word '.repeat(200))).toHaveLength(280);
  });

  it('counts reading time like the client', () => {
    expect(readingMinutes('')).toBe(1);
    expect(readingMinutes('word '.repeat(1000))).toBe(5);
  });

  it('drops control characters and normalises line ends', () => {
    expect(cleanText('a\r\nb\u0000c\td\re')).toBe('a\nbc\td\ne');
  });

  it('keeps link text and drops images, code and markup in ordinary Markdown', () => {
    expect(
      excerptFromMarkdown(
        'Read [the guide](https://a.example/x_(y)) and <b>this</b> ~~now~~.',
      ),
    ).toBe('Read the guide) and this now.');
    const body = [
      '# Heading',
      '![cover](https://img.example/a.webp)',
      '[![badge](https://img.example/b.svg)](https://b.example)',
      '```js\nconst ignored = "words in code";\n```',
      'one [two](https://c.example) three',
    ].join('\n\n');
    expect(readingMinutes(body)).toBe(1);
    expect(readingMinutes(`${'word '.repeat(300)}${body}`)).toBe(2);
  });

  it('leaves malformed Markdown as text', () => {
    expect(excerptFromMarkdown('a [b c [d](e) f')).toBe('a [b c d f');
    expect(excerptFromMarkdown('x < y and [z](')).toBe('x < y and [z](');
    expect(excerptFromMarkdown('x <<a> b')).toBe('x < b');
    expect(readingMinutes('![![![ [ ( ( ```')).toBe(1);
  });

  // Each shape made the old patterns rescan the rest of the body from every
  // opening bracket: about 2 s per helper at this size.
  it.each([
    ['unclosed images', 'a !['],
    ['links without a closing parenthesis', 'a[]('],
    ['unclosed brackets', 'a ['],
    ['unclosed tags', 'a <'],
    ['unclosed code fences', '```a'],
    ['links nested in brackets', '[x](['],
  ])('handles a full-size body of %s in linear time', (_name, unit) => {
    const body = unit.repeat(Math.floor(ARTICLE_BODY_MAX_BYTES / unit.length));
    const started = performance.now();
    excerptFromMarkdown(body);
    readingMinutes(body);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it('measures a full-size article with many links and images', () => {
    const paragraph =
      'Some [linked words](https://a.example/page) and ![a picture](https://img.example/p.webp) here.\n\n';
    const count = Math.floor(ARTICLE_BODY_MAX_BYTES / paragraph.length);
    const body = paragraph.repeat(count);
    const started = performance.now();
    expect(excerptFromMarkdown(body)).toBe(
      'Some linked words and !a picture here.',
    );
    expect(readingMinutes(body)).toBe(Math.round((count * 5) / 200));
    expect(performance.now() - started).toBeLessThan(250);
  });
});
