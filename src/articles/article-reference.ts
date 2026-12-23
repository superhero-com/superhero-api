import { parseImageReference } from '../profile-media/image-reference';

/**
 * Portable names for articles. The CID is the IPFS directory holding
 * `article.md` and `manifest.json`; the on-chain post carries the reference.
 */
export const ARTICLE_REFERENCE_PREFIX = 'ipfs:superhero:articles:';
/** Marks a post as a new version of the article whose id follows. */
export const ARTICLE_EDIT_PREFIX = 'article-edit:';
export const ARTICLE_ID_PATTERN = /^\d{1,20}_v3$/;

export const articleCid = (value: unknown): value is string =>
  typeof value === 'string' && /^bafy[a-z2-7]{55}$/.test(value);
export const articleReference = (cid: string) =>
  `${ARTICLE_REFERENCE_PREFIX}${cid}`;
export const articleEditMarker = (id: string) => `${ARTICLE_EDIT_PREFIX}${id}`;

export function parseArticleReference(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^ipfs:superhero:articles:(bafy[a-z2-7]{55})$/.exec(value);
  return match?.[1];
}

export function parseArticleEdit(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith(ARTICLE_EDIT_PREFIX))
    return undefined;
  const id = value.slice(ARTICLE_EDIT_PREFIX.length);
  return ARTICLE_ID_PATTERN.test(id) ? id : undefined;
}

/**
 * SQL condition that holds unless the post is a new version of an article. The
 * original post stands for every version, so feeds list only that one.
 */
export const notArticleEdit = (media: string) =>
  `CAST(${media} AS text) !~ '"${ARTICLE_EDIT_PREFIX}[0-9]{1,20}_v3"'`;

/** The article parts of a post's media list, in any order. */
export function articleMedia(media: unknown) {
  const items = Array.isArray(media) ? media : [];
  let cid: string | undefined;
  let edits: string | undefined;
  let cover: string | null = null;
  for (const item of items) {
    cid ??= parseArticleReference(item);
    edits ??= parseArticleEdit(item);
    const image = parseImageReference(item);
    if (!cover && image && !image.preview) cover = item as string;
  }
  return { cid, edits, cover };
}

// Inline images and image links. The source part holds no spaces, brackets or
// parentheses, so the scan stays linear on unclosed brackets.
const MARKDOWN_IMAGE =
  /!\[[^[\]]*\]\(\s*<?([^\s()<>[\]]*)>?(?:\s+"[^"]*")?\s*\)/g;
const HTML_IMAGE = /<img\b/i;
const REFERENCE_IMAGE = /!\[[^[\]]*\]\[[^[\]]*\]/;

/**
 * The image CIDs a body uses, in order of first use. Every image must be an
 * `ipfs:superhero:images:` reference; anything else returns `invalid`.
 */
export function markdownImages(body: string): {
  cids: string[];
  invalid: string[];
} {
  const cids: string[] = [];
  const invalid: string[] = [];
  for (const match of body.matchAll(MARKDOWN_IMAGE)) {
    const image = parseImageReference(match[1]);
    if (!image) invalid.push(match[1]);
    else if (!cids.includes(image.cid)) cids.push(image.cid);
  }
  if (HTML_IMAGE.test(body)) invalid.push('<img>');
  if (REFERENCE_IMAGE.test(body)) invalid.push('![…][…]');
  return { cids, invalid };
}
