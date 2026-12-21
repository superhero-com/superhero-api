import { randomBytes } from 'node:crypto';
import { ARTICLE_EXCERPT_MAX } from './articles.constants';

const WORDS_PER_MINUTE = 200;
// No part may contain a bracket, so a scan never runs past the next `[` and a
// body of unclosed `[` or `<` stays linear (unbounded parts were quadratic).
const IMAGE = /!\[[^[\]]*\]\([^)[\]]*\)/g;
const LINK = /\[([^[\]]*)\]\([^)[\]]*\)/g;
const TAG = /<[^<>]*>/g;

/** Drops control characters (keeps tab and newline) and normalises line ends. */
export function cleanText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

/** Minutes to read a Markdown body, at least 1. Same rule as the web client. */
export function readingMinutes(markdown: string): number {
  const text = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(IMAGE, ' ')
    .replace(LINK, '$1')
    .replace(/[#>*_`~-]/g, ' ');
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / WORDS_PER_MINUTE));
}

/** First paragraph of a Markdown body as plain text, for cards and link previews. */
export function excerptFromMarkdown(
  markdown: string,
  max = ARTICLE_EXCERPT_MAX,
): string {
  const paragraph =
    markdown
      .split(/\n{2,}/)
      .map((block) => block.trim())
      .find((block) => block && !/^(#|!\[|```|>|[-*] |\d+\. |<)/.test(block)) ||
    '';
  const plain = paragraph
    .replace(TAG, '')
    .replace(LINK, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

/** A readable, unguessable id: a title slug plus 8 random characters. */
export function articleId(title: string): string {
  const base = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  const suffix = randomBytes(6)
    .toString('base64url')
    .replace(/[^A-Za-z0-9]/g, 'x')
    .slice(0, 8)
    .toLowerCase();
  return `${base || 'article'}-${suffix}`;
}

export function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}
