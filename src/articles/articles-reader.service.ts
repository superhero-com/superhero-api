import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { PostArticleDto } from '@/social/dto/post-article.dto';
import {
  ARTICLE_ID_PATTERN,
  articleMedia,
  isArticlePost,
  notArticleEdit,
  parseArticleReference,
} from './article-reference';
import {
  ArticlePost,
  editedArticles,
  newestEdits,
  newestVersion,
} from './article-versions';
import { ArticleStorage } from './article-storage.service';
import { readDocument, type ArticleManifest } from './article-manifest';
import {
  ARTICLE_LIST_DEFAULT_LIMIT,
  ARTICLE_READ_RETRY_FACTOR,
  ARTICLE_READS_MAX,
} from './articles.constants';

export interface ArticleView extends PostArticleDto {
  post_id: string;
  cid: string;
  author_address: string;
  author_name: string | null;
}

export interface ArticleDetail extends ArticleView {
  body: string;
  language: string | null;
  images: string[];
  manifest: ArticleManifest;
}

interface CachedDocument {
  files: Promise<{ body: string; manifest: ArticleManifest }>;
  /** When IPFS may be asked again; never for a document that was read. */
  retryAt: number;
}

interface Row extends ArticlePost {
  /** `created_at` as Postgres prints it, for an exact cursor. */
  at: string;
}

const notFound = () => new NotFoundException('Article not found');
const SELECT = `SELECT p.id, p.sender_address, p.content, p.media, p.created_at,
  p.created_at::text AS at FROM posts p WHERE ${isArticlePost('p')}`;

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

/**
 * Articles read from the chain index (`posts`) and IPFS. Nothing here is
 * stored: a post carrying `ipfs:superhero:articles:<cid>` is an article, and a
 * later post by the same writer carrying `article-edit:<id>` replaces it.
 */
@Injectable()
export class ArticlesReader {
  private readonly documents = new Map<string, CachedDocument>();
  private reading = 0;

  constructor(
    private readonly db: DataSource,
    private readonly storage: ArticleStorage,
  ) {}

  async list(params: { author?: string; limit?: number; cursor?: string }) {
    const limit = params.limit ?? ARTICLE_LIST_DEFAULT_LIMIT;
    const params_: unknown[] = [];
    const where = [notArticleEdit('p.media')];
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
    const latest = await newestEdits(this.db, page);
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
    const post = await this.post(id);
    if (!post) throw notFound();
    // An edit post's own id opens the article it edits.
    const root = articleMedia(post.media).edits
      ? (await editedArticles(this.db, [id])).get(id)
      : post;
    if (!root) throw notFound();
    const latest = (await newestEdits(this.db, [root])).get(root.id);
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

  private view(
    root: ArticlePost,
    latest: ArticlePost | undefined,
    names: Map<string, string>,
  ): ArticleView | null {
    const version = newestVersion(root, latest);
    return (
      version && {
        ...version,
        post_id: root.id,
        cid: parseArticleReference(version.reference)!,
        author_address: root.sender_address,
        author_name: names.get(root.sender_address) ?? null,
      }
    );
  }

  /** Documents are immutable, so a verified one is kept in memory. */
  private document(cid: string) {
    const cached = this.documents.get(cid);
    if (cached && Date.now() < cached.retryAt) return cached.files;
    if (this.reading >= ARTICLE_READS_MAX)
      throw new ServiceUnavailableException(
        'Too many articles are loading. Try again shortly.',
      );
    // Failed reads must not push good articles out of memory.
    for (const [key, { retryAt }] of this.documents)
      if (retryAt <= Date.now()) this.documents.delete(key);
    if (this.documents.size >= 200)
      this.documents.delete(this.documents.keys().next().value!);
    this.reading++;
    const started = Date.now();
    const document: CachedDocument = {
      files: this.storage
        .read(cid)
        .finally(() => this.reading--)
        .then((files) => readDocument(files, this.storage.network)),
      retryAt: Infinity,
    };
    document.files.catch(() => {
      const failed = Date.now();
      document.retryAt =
        failed + ARTICLE_READ_RETRY_FACTOR * (failed - started);
    });
    this.documents.set(cid, document);
    return document.files;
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
