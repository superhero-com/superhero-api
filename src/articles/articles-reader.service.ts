import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  ARTICLE_EDIT_PREFIX,
  ARTICLE_ID_PATTERN,
  ARTICLE_REFERENCE_PREFIX,
  articleMedia,
  articleReference,
  notArticleEdit,
} from './article-reference';
import { ArticleStorage } from './article-storage.service';
import { readDocument, type ArticleManifest } from './article-manifest';
import { ARTICLE_LIST_DEFAULT_LIMIT } from './articles.constants';

export interface ArticleView {
  id: string;
  post_id: string;
  cid: string;
  reference: string;
  title: string;
  excerpt: string;
  cover: string | null;
  author_address: string;
  author_name: string | null;
  published_at: string;
  updated_at: string;
  edited: boolean;
}

export interface ArticleDetail extends ArticleView {
  body: string;
  language: string | null;
  images: string[];
  manifest: ArticleManifest;
}

interface Row {
  id: string;
  sender_address: string;
  content: string;
  media: unknown;
  created_at: Date;
  /** `created_at` as Postgres prints it, for an exact cursor. */
  at: string;
}

const notFound = () => new NotFoundException('Article not found');
// Only the existing chain index: top-level, visible Tipping posts.
const SELECT = `SELECT p.id, p.sender_address, p.content, p.media, p.created_at,
  p.created_at::text AS at FROM posts p
  WHERE p.is_hidden = false AND p.post_id IS NULL AND p.id ~ '^[0-9]{1,20}_v3$'`;
// Matched as text: reading a JSON element that holds \u0000 or half a surrogate
// pair throws, so one such post would fail the whole list.
const HAS_REFERENCE = `p.media::text ~ '"${ARTICLE_REFERENCE_PREFIX}bafy[a-z2-7]{55}"'`;

const encodeCursor = (row: Row) =>
  Buffer.from(`${row.at}|${row.id}`).toString('base64url');

function decodeCursor(cursor: string) {
  const decoded = Buffer.from(cursor, 'base64url');
  const [at, id, extra] = decoded.toString('utf8').split('|');
  const seconds = at.slice(0, 19).replace(' ', 'T');
  const date = new Date(seconds + 'Z');
  if (
    decoded.toString('base64url') !== cursor ||
    extra !== undefined ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 19) !== seconds ||
    seconds.startsWith('0000') ||
    !id ||
    !ARTICLE_ID_PATTERN.test(id) ||
    !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/.test(at)
  )
    throw new BadRequestException('Invalid cursor');
  return { at, id };
}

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

/**
 * Articles read from the chain index (`posts`) and IPFS. Nothing here is
 * stored: a post carrying `ipfs:superhero:articles:<cid>` is an article, and a
 * later post by the same writer carrying `article-edit:<id>` replaces it.
 */
@Injectable()
export class ArticlesReader {
  private readonly documents = new Map<
    string,
    Promise<{ body: string; manifest: ArticleManifest }>
  >();

  constructor(
    private readonly db: DataSource,
    private readonly storage: ArticleStorage,
  ) {}

  async list(params: { author?: string; limit?: number; cursor?: string }) {
    const limit = params.limit ?? ARTICLE_LIST_DEFAULT_LIMIT;
    const params_: unknown[] = [];
    const where = [HAS_REFERENCE, notArticleEdit('p.media')];
    if (params.author) {
      params_.push(params.author);
      where.push(`p.sender_address = $${params_.length}`);
    }
    if (params.cursor) {
      const { at, id } = decodeCursor(params.cursor);
      params_.push(at, id);
      where.push(
        `(p.created_at, p.id) < ($${params_.length - 1}::timestamp, $${params_.length})`,
      );
    }
    params_.push(limit + 1);
    const rows: Row[] = await this.db.query(
      `${SELECT} AND ${where.join(' AND ')}
      ORDER BY p.created_at DESC, p.id DESC LIMIT $${params_.length}`,
      params_,
    );
    const page = rows.slice(0, limit);
    const latest = await this.latestEdits(page);
    const names = await this.names(page.map((row) => row.sender_address));
    return {
      items: page
        .map((row) => this.view(row, latest.get(row.id), names))
        .filter((item): item is ArticleView => !!item),
      next_cursor:
        rows.length > limit ? encodeCursor(page[page.length - 1]) : null,
    };
  }

  /** From the index alone, for callers that cannot wait for IPFS. */
  async summary(id: string): Promise<ArticleView> {
    if (!ARTICLE_ID_PATTERN.test(id)) throw notFound();
    let root = await this.post(id);
    if (!root) throw notFound();
    // An edit post's own id opens the article it edits.
    const { cid, edits } = articleMedia(root.media);
    if (!cid) throw notFound();
    if (edits) {
      const original = await this.post(edits);
      if (!original || !this.canEdit(original, root)) throw notFound();
      root = original;
    }
    const originalMedia = articleMedia(root.media);
    if (!originalMedia.cid || originalMedia.edits) throw notFound();
    const latest = (await this.latestEdits([root])).get(root.id);
    const names = await this.names([root.sender_address]);
    const view = this.view(root, latest, names);
    if (!view) throw notFound();
    return view;
  }

  async get(id: string): Promise<ArticleDetail> {
    const view = await this.summary(id);
    const { body, manifest } = await this.document(view.cid);
    // A verified CID can be reused by a different post. Check the binding on every access.
    if (
      manifest.owner !== view.author_address ||
      manifest.title !== view.title ||
      manifest.cover !== view.cover ||
      manifest.supersedes !== (view.edited ? view.id : null)
    )
      throw notFound();
    return {
      ...view,
      body,
      language: manifest.language,
      images: manifest.images,
      manifest,
    };
  }

  /** Refuses a new version of anything but the writer's own article. */
  async assertEditable(id: string, owner: string) {
    const [post]: {
      sender_address: string;
      media: unknown;
      post_id: string | null;
      is_hidden: boolean;
    }[] = await this.db.query(
      `SELECT sender_address, media, post_id, is_hidden FROM posts WHERE id = $1`,
      [id],
    );
    if (!post)
      throw new ConflictException(
        'This article is not indexed yet. Try again shortly.',
      );
    if (post.sender_address !== owner)
      throw new BadRequestException('You can only edit your own articles.');
    const { cid, edits } = articleMedia(post.media);
    if (edits)
      throw new BadRequestException(
        'Edit the original article, not one of its versions.',
      );
    if (!cid || post.post_id || post.is_hidden)
      throw new BadRequestException('This post is not a published article.');
  }

  private async post(id: string): Promise<Row | undefined> {
    const rows: Row[] = await this.db.query(`${SELECT} AND p.id = $1`, [id]);
    return rows[0];
  }

  private canEdit(root: Row, edit: Row) {
    // V3 post numbers are sequential, including for posts in the same block.
    return (
      root.sender_address === edit.sender_address &&
      BigInt(edit.id.slice(0, -3)) > BigInt(root.id.slice(0, -3))
    );
  }

  /** Newest edit by the same writer for each article. */
  private async latestEdits(roots: Row[]) {
    const latest = new Map<string, Row>();
    if (!roots.length) return latest;
    const edits: Row[] = await this.db.query(
      `${SELECT} AND ${HAS_REFERENCE}
      AND p.sender_address = ANY($1::text[])
      AND p.media::text LIKE ANY($2::text[])
      ORDER BY length(p.id), p.id`,
      [
        [...new Set(roots.map((row) => row.sender_address))],
        roots.map((row) => `%"${ARTICLE_EDIT_PREFIX}${row.id}"%`),
      ],
    );
    const originals = new Map(roots.map((row) => [row.id, row]));
    for (const edit of edits) {
      const target = articleMedia(edit.media).edits;
      const root = target && originals.get(target);
      if (root && this.canEdit(root, edit)) latest.set(root.id, edit);
    }
    return latest;
  }

  private view(
    root: Row,
    latest: Row | undefined,
    names: Map<string, string>,
  ): ArticleView | null {
    const current = latest ?? root;
    const { cid, cover } = articleMedia(current.media);
    if (!cid) return null;
    const { title, excerpt } = splitPostContent(current.content);
    return {
      id: root.id,
      post_id: root.id,
      cid,
      reference: articleReference(cid),
      title,
      excerpt,
      cover,
      author_address: root.sender_address,
      author_name: names.get(root.sender_address) ?? null,
      published_at: new Date(root.created_at).toISOString(),
      updated_at: new Date(current.created_at).toISOString(),
      edited: !!latest,
    };
  }

  /** Documents are immutable, so a verified one is kept in memory. */
  private document(cid: string) {
    let cached = this.documents.get(cid);
    if (!cached) {
      if (this.documents.size >= 200)
        this.documents.delete(this.documents.keys().next().value!);
      cached = this.storage
        .read(cid)
        .then((files) => readDocument(files, this.storage.network));
      cached.catch(() => {
        if (this.documents.get(cid) === cached) this.documents.delete(cid);
      });
      this.documents.set(cid, cached);
    }
    return cached;
  }

  private async names(addresses: string[]) {
    const names = new Map<string, string>();
    const unique = [...new Set(addresses)];
    if (!unique.length) return names;
    const profiles: {
      address: string;
      public_name: string | null;
      chain_name: string | null;
      fullname: string | null;
      username: string | null;
    }[] = await this.db.query(
      `SELECT address, public_name, chain_name, fullname, username
      FROM profile_cache WHERE address = ANY($1::text[])`,
      [unique],
    );
    for (const profile of profiles) {
      const name =
        profile.public_name ||
        profile.chain_name ||
        profile.fullname ||
        profile.username;
      if (name) names.set(profile.address, name);
    }
    return names;
  }
}
