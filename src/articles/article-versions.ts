import type { PostArticleDto } from '@/social/dto/post-article.dto';
import {
  ARTICLE_ID_PATTERN,
  articleMedia,
  articleReference,
  editTarget,
  isEdit,
  isOriginalOf,
  newestMarkedEdits,
  postedAfter,
} from './article-reference';
import { articlePostContent } from './articles.constants';

interface Db {
  query(sql: string, parameters: unknown[]): Promise<any>;
}

/** The part of a `posts` row that makes one version of an article. */
export interface ArticlePost {
  id: string;
  sender_address: string;
  content: string;
  media: unknown;
  created_at: Date;
}

const columns = (post: string) =>
  `${post}.id, ${post}.sender_address, ${post}.content, ${post}.media, ${post}.created_at`;

const byKey = (rows: (ArticlePost & { key: string })[]) =>
  new Map<string, ArticlePost>(rows.map((row) => [row.key, row]));

/** The original article of each edit post, by the id of the edit. */
export const editedArticles = async (db: Db, edits: string[]) =>
  byKey(
    edits.length
      ? await db.query(
          `SELECT edit.id AS key, ${columns('original')}
          FROM posts edit JOIN posts original ON ${isOriginalOf(editTarget)}
          WHERE ${isEdit} AND edit.id = ANY($1::text[])`,
          [edits],
        )
      : [],
  );

/**
 * The newest edit of each edited article, by the id of the article. Pass only
 * first versions: they are not looked up again, which would take seconds for a
 * writer with thousands of edited articles.
 */
export const newestEdits = async (db: Db, articles: ArticlePost[]) =>
  byKey(
    articles.length
      ? await db.query(
          `SELECT article.id AS key, ${columns('version')}
          FROM (${newestMarkedEdits('edit.sender_address = ANY($2::text[])')}) edit
          JOIN unnest($1::text[], $2::text[]) article (id, sender)
            ON article.id = edit.target AND article.sender = edit.sender_address
            AND ${postedAfter('edit.id', 'article.id')}
          JOIN posts version ON version.id = edit.id`,
          [
            articles.map((article) => article.id),
            articles.map((article) => article.sender_address),
          ],
        )
      : [],
  );

/** The post text is `<title>\n\n<excerpt>`. */
export function splitPostContent(content: string) {
  const at = content.indexOf('\n\n');
  return at < 0
    ? { title: content.trim(), excerpt: '' }
    : {
        title: content.slice(0, at).trim(),
        excerpt: content.slice(at + 2).trim(),
      };
}

export function newestVersion(
  original: ArticlePost,
  edit: ArticlePost | undefined,
): PostArticleDto | null {
  const current = edit ?? original;
  const { cid, cover } = articleMedia(current.media);
  if (!cid) return null;
  return {
    id: original.id,
    reference: articleReference(cid),
    ...splitPostContent(current.content),
    cover,
    published_at: new Date(original.created_at).toISOString(),
    updated_at: new Date(current.created_at).toISOString(),
    edited: !!edit,
  };
}

interface PostWithArticle extends ArticlePost {
  post_id?: string | null;
  is_hidden?: boolean;
  article?: PostArticleDto | null;
}

/**
 * Sets `article` on the posts that carry an article document. It is null when
 * the post names one but is no version of it, such as a forged edit.
 */
export async function attachArticles(db: Db, posts: PostWithArticle[]) {
  const carriers = posts.filter((post) => articleMedia(post.media).cid);
  if (!carriers.length) return;

  const marked = (post: ArticlePost) => !!articleMedia(post.media).edits;
  const edited = await editedArticles(
    db,
    carriers.filter(marked).map((post) => post.id),
  );
  const originalOf = (post: PostWithArticle) => {
    if (post.post_id || post.is_hidden || !ARTICLE_ID_PATTERN.test(post.id))
      return undefined;
    return marked(post) ? edited.get(post.id) : post;
  };
  const newest = await newestEdits(
    db,
    carriers.flatMap((post) => originalOf(post) ?? []),
  );
  for (const post of carriers) {
    const original = originalOf(post);
    post.article = original
      ? newestVersion(original, newest.get(original.id))
      : null;
  }
}

/** The text a post shows: for an article, that of its newest version. */
export const shownText = (post: {
  content: string;
  article?: PostArticleDto | null;
}) =>
  post.article
    ? articlePostContent(post.article.title, post.article.excerpt)
    : post.content;
