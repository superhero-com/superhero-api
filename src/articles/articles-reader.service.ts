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
} from './article-reference';
import { ArticleStorage, sha256 } from './article-storage.service';
import type { ArticleManifest } from './article-documents.service';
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
  WHERE p.is_hidden = false AND p.post_id IS NULL`;
// posts.media is `json`; these match on its text elements.
// CASE keeps a malformed non-array value from failing the whole query.
const mediaHas = (condition: string) =>
  `(CASE WHEN json_typeof(p.media) = 'array' THEN EXISTS (SELECT 1 FROM json_array_elements_text(p.media) m WHERE ${condition}) ELSE false END)`;
const HAS_REFERENCE = mediaHas(`m LIKE '${ARTICLE_REFERENCE_PREFIX}%'`);
const IS_EDIT = mediaHas(`m LIKE '${ARTICLE_EDIT_PREFIX}%'`);

const encodeCursor = (row: Row) =>
  Buffer.from(`${row.at}|${row.id}`).toString('base64url');

function decodeCursor(cursor: string) {
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (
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
    const where = [HAS_REFERENCE, `NOT ${IS_EDIT}`];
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
    const { edits } = articleMedia(root.media);
    if (edits) {
      const original = await this.post(edits);
      if (!original || original.sender_address !== root.sender_address)
        throw notFound();
      root = original;
    }
    if (!articleMedia(root.media).cid || articleMedia(root.media).edits)
      throw notFound();
    const latest = (await this.latestEdits([root])).get(root.id);
    const names = await this.names([root.sender_address]);
    const view = this.view(root, latest, names);
    if (!view) throw notFound();
    return view;
  }

  async get(id: string): Promise<ArticleDetail> {
    const view = await this.summary(id);
    const { body, manifest } = await this.document(view.cid);
    if (manifest.owner !== view.author_address) throw notFound();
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

  /** Newest edit by the same writer for each article. */
  private async latestEdits(roots: Row[]) {
    const latest = new Map<string, Row>();
    if (!roots.length) return latest;
    const edits: Row[] = await this.db.query(
      `${SELECT} AND ${HAS_REFERENCE}
      AND p.sender_address = ANY($1::text[])
      AND ${mediaHas('m = ANY($2::text[])')}
      ORDER BY p.created_at ASC, p.id ASC`,
      [
        [...new Set(roots.map((row) => row.sender_address))],
        roots.map((row) => `${ARTICLE_EDIT_PREFIX}${row.id}`),
      ],
    );
    const owners = new Map(roots.map((row) => [row.id, row.sender_address]));
    for (const edit of edits) {
      const target = articleMedia(edit.media).edits;
      if (target && owners.get(target) === edit.sender_address)
        latest.set(target, edit);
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
      cached = this.load(cid);
      cached.catch(() => this.documents.delete(cid));
      this.documents.set(cid, cached);
    }
    return cached;
  }

  private async load(cid: string) {
    const files = await this.storage.read(cid);
    let manifest: ArticleManifest;
    try {
      manifest = JSON.parse(files['manifest.json'].toString('utf8'));
    } catch {
      throw notFound();
    }
    const markdown = files['article.md'];
    if (
      manifest?.version !== 1 ||
      manifest.kind !== 'superhero-article' ||
      manifest.body?.bytes !== markdown.length ||
      manifest.body?.sha256 !== sha256(markdown)
    )
      throw notFound();
    return { body: markdown.toString('utf8'), manifest };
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
