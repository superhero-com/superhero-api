import { ARTICLE_BODY_MAX_BYTES } from './articles.constants';
import { cleanText, excerptFromMarkdown } from './articles.text';

describe('article text helpers', () => {
  it('takes the first prose paragraph as the excerpt, without markup or html', () => {
    expect(
      excerptFromMarkdown(
        '# Title\n\n![img](https://x)\n\n<script>alert(1)</script>\n\nSome **bold** [text](https://a).',
      ),
    ).toBe('Some bold text.');
    expect(excerptFromMarkdown('word '.repeat(200))).toHaveLength(280);
  });

  it('drops control characters and normalises line ends', () => {
    expect(cleanText('a\r\nb\u0000c\td\re')).toBe('a\nbc\td\ne');
  });

  it('keeps link text and drops markup in ordinary Markdown', () => {
    expect(
      excerptFromMarkdown(
        'Read [the guide](https://a.example/x_(y)) and <b>this</b> ~~now~~.',
      ),
    ).toBe('Read the guide) and this now.');
  });

  it('leaves malformed Markdown as text', () => {
    expect(excerptFromMarkdown('a [b c [d](e) f')).toBe('a [b c d f');
    expect(excerptFromMarkdown('x < y and [z](')).toBe('x < y and [z](');
    expect(excerptFromMarkdown('x <<a> b')).toBe('x < b');
  });

  // Each shape made the old patterns rescan the rest of the body from every
  // opening bracket: about 2 s at this size.
  it.each([
    ['unclosed images', 'a !['],
    ['links without a closing parenthesis', 'a[]('],
    ['unclosed brackets', 'a ['],
    ['unclosed tags', 'a <'],
    ['links nested in brackets', '[x](['],
  ])('handles a full-size body of %s in linear time', (_name, unit) => {
    const body = unit.repeat(Math.floor(ARTICLE_BODY_MAX_BYTES / unit.length));
    const started = performance.now();
    excerptFromMarkdown(body);
    expect(performance.now() - started).toBeLessThan(1000);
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
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
