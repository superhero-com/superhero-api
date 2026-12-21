import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, MoreThan, Repository } from 'typeorm';
import { ProfileCache } from '@/profile/entities/profile-cache.entity';
import {
  imageCid,
  PROFILE_MEDIA_CONFIG,
  type ProfileMediaConfig,
} from '@/profile-media/profile-media.config';
import {
  ARTICLE_BODY_MAX_BYTES,
  ARTICLE_CREATE_PER_HOUR,
  ARTICLE_ID_PATTERN,
  ARTICLE_LIST_DEFAULT_LIMIT,
  ARTICLE_TITLE_MAX,
  type ArticleListStatus,
  type ArticleStatus,
} from './articles.constants';
import { ARTICLES_CONFIG, ArticlesConfig } from './articles.config';
import {
  articleId,
  byteLength,
  cleanText,
  excerptFromMarkdown,
  readingMinutes,
} from './articles.text';
import { CreateArticleDto, UpdateArticleDto } from './dto/article.dto';
import { Article } from './entities/article.entity';

/** What the web client reads (`ArticleDto` in superhero `src/features/articles/types.ts`). */
export interface ArticleView {
  id: string;
  title: string;
  excerpt: string;
  body?: string;
  cover_url: string | null;
  author_address: string;
  author_name: string | null;
  /** First publish time; for a draft, when it was created. */
  published_at: string;
  reading_minutes: number;
  post_id: string | null;
  language: string | null;
  status: ArticleStatus;
  created_at: string;
  updated_at: string;
}

export interface ArticlePage {
  items: ArticleView[];
  next_cursor: string | null;
}

const COVER_FILES = ['image.webp', 'thumb.webp'];
const COVER_CID = /\/images\/(bafy[a-z2-7]{55})\/(?:image|thumb)\.webp$/;

/** The profile-media image a stored or validated cover URL points to. */
const coverCid = (url: string | null): string | null =>
  (url && COVER_CID.exec(url)?.[1]) || null;

const encodeCursor = (at: Date, id: string) =>
  Buffer.from(`${at.toISOString()}|${id}`).toString('base64url');

function decodeCursor(cursor: string): { at: Date; id: string } {
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const date = new Date(at);
  if (!id || !ARTICLE_ID_PATTERN.test(id) || Number.isNaN(date.getTime()))
    throw new BadRequestException('Invalid cursor');
  return { at: date, id };
}

const notFound = () => new NotFoundException('Article not found');

const coverUnavailable = () =>
  new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    error: 'cover_unavailable',
    message: 'This cover image is no longer available. Add it again.',
  });

@Injectable()
export class ArticlesService {
  /** Every column but the body, which list items never carry. */
  private readonly listColumns: string[];

  constructor(
    @InjectRepository(Article)
    private readonly articles: Repository<Article>,
    @InjectRepository(ProfileCache)
    private readonly profiles: Repository<ProfileCache>,
    @Inject(ARTICLES_CONFIG) private readonly config: ArticlesConfig,
    @Inject(PROFILE_MEDIA_CONFIG) private readonly media: ProfileMediaConfig,
  ) {
    this.listColumns = articles.metadata.columns
      .map((column) => column.propertyName)
      .filter((name) => name !== 'body')
      .map((name) => `article.${name}`);
  }

  /**
   * Published articles, newest first, or one writer's drafts, last edited
   * first. Hidden articles never appear here. The caller passes the signed-in
   * writer as `author` for drafts.
   */
  async list(params: {
    author?: string;
    limit?: number;
    cursor?: string;
    status?: ArticleListStatus;
  }): Promise<ArticlePage> {
    const limit = params.limit ?? ARTICLE_LIST_DEFAULT_LIMIT;
    const drafts = params.status === 'draft';
    if (drafts && !params.author)
      throw new BadRequestException('Drafts are listed for their writer only.');
    // The database keeps microseconds and cursors keep milliseconds, so drafts
    // sort and page at millisecond precision. Publication times are already
    // whole milliseconds.
    const at = drafts
      ? "date_trunc('milliseconds', article.updated_at)"
      : 'article.published_at';
    const query = this.articles
      .createQueryBuilder('article')
      .select(this.listColumns)
      .where('article.status = :status', {
        status: drafts ? 'draft' : 'published',
      })
      .orderBy(at, 'DESC')
      .addOrderBy('article.id', 'DESC')
      .take(limit + 1);
    if (params.author)
      query.andWhere('article.author_address = :author', {
        author: params.author,
      });
    if (params.cursor) {
      const cursor = decodeCursor(params.cursor);
      // A row comparison, so the index range starts at the cursor.
      query.andWhere(`(${at}, article.id) < (:at, :id)`, cursor);
    }
    const rows = await query.getMany();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: await this.views(page, false),
      next_cursor:
        rows.length > limit
          ? encodeCursor(
              drafts ? last.updated_at : (last.published_at as Date),
              last.id,
            )
          : null,
    };
  }

  /** One article. Drafts and hidden articles are only shown to their writer. */
  async get(id: string, viewer: string | null): Promise<ArticleView> {
    const article = await this.find(id);
    if (article.status !== 'published' && article.author_address !== viewer)
      throw notFound();
    return (await this.views([article], true))[0];
  }

  async create(author: string, input: CreateArticleDto): Promise<ArticleView> {
    const recent = await this.articles.count({
      where: {
        author_address: author,
        created_at: MoreThan(new Date(Date.now() - 60 * 60 * 1000)),
      },
    });
    if (recent >= ARTICLE_CREATE_PER_HOUR)
      throw new HttpException(
        'Too many new articles. Try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    const status = input.status ?? 'draft';
    const title = this.title(input.title);
    const article = this.articles.create({
      id: articleId(title),
      author_address: author,
      title,
      ...this.body(input.body, status),
      cover_url: this.coverUrl(input.cover_url),
      language: input.language ?? null,
      post_id: null,
      status,
      published_at: status === 'published' ? new Date() : null,
    });
    await this.articles.manager.transaction(async (manager) => {
      const cid = coverCid(article.cover_url);
      if (cid) await this.claimCover(manager, author, cid);
      await manager.insert(Article, article);
      if (cid) await this.keepCover(manager, article.id, cid);
    });
    return this.get(article.id, author);
  }

  /**
   * Writes only the fields the request names, under a row lock, so a
   * concurrent edit, moderation or sharing link is never overwritten with
   * what this request read earlier.
   */
  async update(
    id: string,
    author: string,
    input: UpdateArticleDto,
  ): Promise<ArticleView> {
    if (!ARTICLE_ID_PATTERN.test(id)) throw notFound();
    await this.articles.manager.transaction(async (manager) => {
      const article = await manager.findOne(Article, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      this.assertOwner(article, author);
      if (article.status === 'hidden')
        throw new ForbiddenException('This article was hidden by moderation.');
      const changes = this.changes(article, input);
      if (changes.post_id)
        await this.checkSharingPost(manager, article, changes.post_id);
      const cid = coverCid(changes.cover_url ?? null);
      const coverChanged =
        changes.cover_url !== undefined && cid !== coverCid(article.cover_url);
      if (coverChanged && cid) await this.claimCover(manager, author, cid);
      if (Object.keys(changes).length)
        await manager.update(Article, { id }, changes);
      if (coverChanged) await this.keepCover(manager, id, cid);
    });
    return this.get(id, author);
  }

  /**
   * Deletes the article. Its cover reference goes with it (the foreign key
   * cascades), and its sharing post, if any, stays on chain.
   */
  async remove(id: string, author: string): Promise<void> {
    this.assertOwner(await this.find(id), author);
    await this.articles.delete({ id, author_address: author });
  }

  private async find(id: string): Promise<Article> {
    if (!ARTICLE_ID_PATTERN.test(id)) throw notFound();
    const article = await this.articles.findOne({ where: { id } });
    if (!article) throw notFound();
    return article;
  }

  private assertOwner(
    article: Article | null,
    author: string,
  ): asserts article is Article {
    if (!article) throw notFound();
    if (article.author_address === author) return;
    // A draft stays invisible to everyone else, even through a write.
    if (article.status !== 'published') throw notFound();
    throw new ForbiddenException('Only the writer can change this article.');
  }

  private changes(article: Article, input: UpdateArticleDto): Partial<Article> {
    const changes: Partial<Article> = {};
    const status = input.status ?? article.status;
    if (input.title !== undefined) changes.title = this.title(input.title);
    if (input.body !== undefined)
      Object.assign(changes, this.body(input.body, status));
    else if (status === 'published' && !article.body.trim())
      throw new BadRequestException('Write something before publishing.');
    if (input.cover_url !== undefined)
      changes.cover_url = this.coverUrl(input.cover_url);
    if (input.language !== undefined) changes.language = input.language;
    if (input.status !== undefined) {
      changes.status = input.status;
      if (input.status === 'published' && !article.published_at)
        changes.published_at = new Date();
    }
    if (input.post_id !== undefined && input.post_id !== article.post_id) {
      if (article.post_id)
        throw new BadRequestException('This article is already shared.');
      if (status !== 'published')
        throw new BadRequestException(
          'Only a published article can be shared.',
        );
      changes.post_id = input.post_id;
    }
    return changes;
  }

  /**
   * The sharing post must be the writer's own post linking to this article,
   * so nobody can attach an unrelated post (and its tips and replies).
   */
  private async checkSharingPost(
    manager: EntityManager,
    article: Article,
    postId: string,
  ): Promise<void> {
    const post: { sender_address: string; content: string } | undefined =
      await manager
        .createQueryBuilder()
        .select([
          'post.sender_address AS sender_address',
          'post.content AS content',
        ])
        .from('posts', 'post')
        .where('post.id = :id', { id: postId })
        .getRawOne();
    // The editor links the post as soon as it is mined, which can be before
    // the indexer has stored it.
    if (!post)
      throw new HttpException(
        {
          statusCode: HttpStatus.CONFLICT,
          error: 'post_not_indexed',
          message: 'The sharing post is not indexed yet. Try again shortly.',
          retryAfter: 5,
        },
        HttpStatus.CONFLICT,
      );
    if (
      post.sender_address !== article.author_address ||
      !this.linksToArticle(post.content, article.id)
    )
      throw new BadRequestException('This post does not share this article.');
  }

  /** True when the text holds this article's link on a sign-in origin. */
  private linksToArticle(content: string, id: string): boolean {
    const links = this.config.webOrigins.map(
      (origin) => `${origin}/articles/${id}`,
    );
    return content
      .split(/\s+/)
      .some((word) =>
        links.some(
          (link) =>
            word.startsWith(link) &&
            /^\/?[.,;:!?'")]*$/.test(word.slice(link.length)),
        ),
      );
  }

  private title(value: string): string {
    const title = cleanText(value).replace(/\s+/g, ' ').trim();
    if (!title) throw new BadRequestException('Add a title.');
    if (title.length > ARTICLE_TITLE_MAX)
      throw new BadRequestException(
        `The title can be up to ${ARTICLE_TITLE_MAX} characters.`,
      );
    return title;
  }

  /** The body and the fields derived from it. */
  private body(
    value: string,
    status: ArticleStatus,
  ): Pick<Article, 'body' | 'excerpt' | 'reading_minutes'> {
    const body = cleanText(value);
    if (byteLength(body) > ARTICLE_BODY_MAX_BYTES)
      throw new BadRequestException(
        `The article can be up to ${ARTICLE_BODY_MAX_BYTES / 1000} KB.`,
      );
    if (status === 'published' && !body.trim())
      throw new BadRequestException('Write something before publishing.');
    return {
      body,
      excerpt: excerptFromMarkdown(body),
      reading_minutes: readingMinutes(body),
    };
  }

  /**
   * A new cover must be the writer's own ready post image. The share lock
   * makes image cleanup, which locks the image before its final check, wait
   * for this save and then see its reference, or makes this save see the
   * cleanup and refuse the image.
   */
  private async claimCover(
    manager: EntityManager,
    author: string,
    cid: string,
  ): Promise<void> {
    if (!this.media.scope) throw coverUnavailable();
    // Configured, but switched off by its startup checks until a restart. The
    // editor drops a cover refused as unavailable, so let the writer retry.
    if (!this.media.enabled)
      throw new ServiceUnavailableException(
        'Cover images are unavailable right now. Try again later.',
      );
    const [image] = await manager.query(
      `SELECT cid FROM profile_media_assets
        WHERE scope = $1 AND cid = $2 AND address = $3 AND role = 'post'
          AND ready AND cleanup_requested_at IS NULL AND deleted_at IS NULL
        FOR SHARE`,
      [this.media.scope, cid, author],
    );
    if (!image) throw coverUnavailable();
  }

  /** Points the article's cover reference at `cid`, or releases it for null. */
  private async keepCover(
    manager: EntityManager,
    articleId: string,
    cid: string | null,
  ): Promise<void> {
    if (!cid) {
      await manager.query('DELETE FROM article_covers WHERE article_id = $1', [
        articleId,
      ]);
      return;
    }
    await manager.query(
      `INSERT INTO article_covers (article_id, scope, cid) VALUES ($1, $2, $3)
       ON CONFLICT (article_id)
       DO UPDATE SET scope = EXCLUDED.scope, cid = EXCLUDED.cid, created_at = now()`,
      [articleId, this.media.scope, cid],
    );
  }

  /** A cover is an image uploaded through profile media, never an arbitrary tracker. */
  private coverUrl(value: string | null | undefined): string | null {
    if (!value) return null;
    const prefix = `${this.config.coverBaseUrl}/images/`;
    const [cid, file, ...rest] = value.startsWith(prefix)
      ? value.slice(prefix.length).split('/')
      : [];
    if (!imageCid(cid) || !COVER_FILES.includes(file) || rest.length)
      throw new BadRequestException('Covers must be uploaded to Superhero.');
    return value;
  }

  private async views(
    articles: Article[],
    withBody: boolean,
  ): Promise<ArticleView[]> {
    const addresses = [...new Set(articles.map((a) => a.author_address))];
    const names = new Map<string, string>();
    if (addresses.length) {
      const profiles = await this.profiles.find({
        where: { address: In(addresses) },
        select: {
          address: true,
          public_name: true,
          chain_name: true,
          fullname: true,
          username: true,
        },
      });
      for (const profile of profiles) {
        const name =
          profile.public_name ||
          profile.chain_name ||
          profile.fullname ||
          profile.username;
        if (name) names.set(profile.address, name);
      }
    }
    return articles.map((article) => ({
      id: article.id,
      title: article.title,
      excerpt: article.excerpt,
      ...(withBody ? { body: article.body } : {}),
      cover_url: article.cover_url,
      author_address: article.author_address,
      author_name: names.get(article.author_address) ?? null,
      published_at: (article.published_at ?? article.created_at).toISOString(),
      reading_minutes: article.reading_minutes,
      post_id: article.post_id,
      language: article.language,
      status: article.status,
      created_at: article.created_at.toISOString(),
      updated_at: article.updated_at.toISOString(),
    }));
  }
}
