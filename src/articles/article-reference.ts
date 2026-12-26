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
 * Start of an entry in a media list read as text. A quote typed inside an entry
 * follows a backslash, so a URL that contains a marker does not match.
 */
const ENTRY = '[[, ]"';

/** SQL condition for a post naming the article it edits. */
export const isMarkedEdit = (media: string) =>
  `CAST(${media} AS text) ~ '${ENTRY}${ARTICLE_EDIT_PREFIX}[0-9]+_v3"'`;

/**
 * SQL condition that holds unless the post is a new version of an article. The
 * original post stands for every version, so lists show only that one.
 */
export const notArticleEdit = (media: string) => `NOT ${isMarkedEdit(media)}`;

/**
 * SQL condition for a visible, top-level post that carries an article document.
 * Media is matched as text: reading a JSON element that holds \u0000 or half a
 * surrogate pair throws, so one such post would fail the whole query. `LIKE`
 * checks the CID length: `{55}` in the pattern is three times slower.
 */
export const isArticlePost = (post: string) =>
  `${post}.is_hidden = false AND ${post}.post_id IS NULL
  AND ${post}.id ~ '^[0-9]{1,20}_v3$'
  AND CAST(${post}.media AS text) ~ '${ENTRY}${ARTICLE_REFERENCE_PREFIX}bafy[a-z2-7]+"'
  AND CAST(${post}.media AS text) LIKE '%:bafy${'_'.repeat(55)}"%'`;

/** Only candidates. A published article may have been edited or withdrawn. */
export const coverCandidates = `SELECT p.id FROM posts p
  WHERE ${isArticlePost('p')}
    AND substring(CAST(p.media AS text) from '${ENTRY}(ipfs:superhero:images:bafy[a-z2-7]{55})"') = $1
  ORDER BY length(p.id), p.id LIMIT 8`;

// Post numbers are sequential, including for posts in the same block.
export const postedAfter = (id: string, other: string) =>
  `(length(${id}), ${id}) > (length(${other}), ${other})`;

/** SQL condition for an `edit` post that can be a version of an article. */
export const isEdit = `${isMarkedEdit('edit.media')} AND ${isArticlePost('edit')}`;

/** SQL for the id of the article an `edit` post names. */
export const editTarget = `substring(CAST(edit.media AS text) from '${ENTRY}${ARTICLE_EDIT_PREFIX}([^"]+)"')`;

/**
 * SQL condition for the `original` of an edit. Anyone can post an edit marker,
 * so it only counts from the article's writer. That check is not a plain `=`:
 * Postgres would use it to read the writer's whole history for every edit.
 */
export const isOriginalOf = (target: string) =>
  `original.id = ${target}
  AND original.sender_address IS NOT DISTINCT FROM edit.sender_address
  AND ${isArticlePost('original')} AND ${notArticleEdit('original.media')}
  AND ${postedAfter('edit.id', 'original.id')}`;

/**
 * SQL list `(id, sender_address, target)` of each writer's newest edit that
 * `matches`, per article named. Whether that article is theirs is left to the
 * caller, so thousands of edits of one article need a single check.
 */
export const newestMarkedEdits = (matches: string) =>
  `SELECT DISTINCT ON (edit.sender_address, target)
    edit.id, edit.sender_address, ${editTarget} AS target
  FROM posts edit WHERE ${isEdit} AND (${matches})
  ORDER BY edit.sender_address, target, length(edit.id) DESC, edit.id DESC`;

const newestEditIds = (matches = 'true') =>
  `SELECT original.id AS original_id, edit.id
  FROM (${newestMarkedEdits(matches)}) edit
  JOIN posts original ON ${isOriginalOf('edit.target')}`;

/** SQL condition for a `post` that `matches` itself or in one of its edits. */
export const anyVersion = (matches: (version: string) => string) =>
  `(${matches('post')} OR post.id IN (
    SELECT original_id FROM (${newestEditIds(matches('edit'))}) matching
  ))`;

/**
 * SQL condition for a `post` whose newest version is in the `ids` list. That
 * is worked out once per edit first: as a filter, Postgres may repeat it for
 * every pair of edits.
 */
export const newestVersionIn = (ids: string) =>
  `post.id IN (
    WITH newest AS MATERIALIZED (
      SELECT original_id, id IN (${ids}) AS listed
      FROM (${newestEditIds()}) edits
    )
    SELECT listed.id FROM (${ids}) listed (id)
    WHERE listed.id NOT IN (SELECT original_id FROM newest)
    UNION ALL
    SELECT original_id FROM newest WHERE listed
  )`;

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
// parentheses, so the scan stays linear on unclosed brackets. `(?!\s)` does the
// same for long runs of spaces: without it, 99 kB of them block for seconds.
const MARKDOWN_IMAGE =
  /!\[[^[\]]*\]\(\s*(?!\s)<?([^\s()<>[\]]*)>?(?:\s+"[^"]*")?\s*\)/g;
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
