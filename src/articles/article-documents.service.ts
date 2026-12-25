import type { EntityManager } from 'typeorm';
import {
  BadRequestException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ProfileMediaAuth } from '@/profile-media/profile-media-auth.service';
import { IMAGE_POLICY } from '../profile-media/image-screening';
import { ProfileMediaDatabase } from '@/profile-media/profile-media-database.service';
import {
  PROFILE_MEDIA_CONFIG,
  ProfileMediaConfig,
} from '@/profile-media/profile-media.config';
import { articleEditMarker, articleReference } from './article-reference';
import { ArticleStorage, sha256 } from './article-storage.service';
import {
  ARTICLE_BODY_MAX_BYTES,
  ARTICLE_DOCUMENTS_PER_DAY,
  ARTICLE_DOCUMENTS_PER_DAY_TOTAL,
  ARTICLE_DOCUMENTS_PER_HOUR,
  ARTICLE_PINS_MAX,
  articlePostContent,
} from './articles.constants';
import { byteLength, cleanText, excerptFromMarkdown } from './articles.text';
import { ArticleDocumentDto } from './dto/article.dto';
import { articleImages, buildManifest, cleanTitle } from './article-manifest';
import { ArticlesReader } from './articles-reader.service';

/**
 * Builds and pins the article document before the writer signs the post.
 * The images it uses must be the writer's own uploaded post images; they are
 * retained here exactly like post attachments, so cleanup never removes an
 * image an article on chain points to.
 */
@Injectable()
export class ArticleDocuments {
  private pinning = 0;

  constructor(
    private readonly storage: ArticleStorage,
    private readonly reader: ArticlesReader,
    private readonly auth: ProfileMediaAuth,
    private readonly db: ProfileMediaDatabase,
    @Inject(PROFILE_MEDIA_CONFIG) private readonly media: ProfileMediaConfig,
  ) {}

  async create(owner: string, input: ArticleDocumentDto) {
    if (!this.media.enabled)
      throw new ServiceUnavailableException('Articles are unavailable');
    const title = cleanTitle(input.title);
    const body = cleanText(input.body).trim();
    if (!body)
      throw new BadRequestException('Write something before publishing.');
    if (byteLength(body) > ARTICLE_BODY_MAX_BYTES)
      throw new BadRequestException(
        `The article can be up to ${ARTICLE_BODY_MAX_BYTES / 1000} KB.`,
      );
    const { cids, cover } = articleImages(body, input.cover);
    if (input.supersedes)
      await this.reader.assertEditable(input.supersedes, owner);
    if (!(await this.storage.healthy()))
      throw new ServiceUnavailableException(
        'Article storage is unavailable. Keep your draft and try again later.',
      );
    const markdown = Buffer.from(body, 'utf8');
    const manifest = buildManifest({
      network: this.media.network,
      owner,
      title,
      language: input.language ?? null,
      cover,
      images: cids,
      body: {
        name: 'article.md',
        bytes: markdown.length,
        sha256: sha256(markdown),
      },
      supersedes: input.supersedes ?? null,
    });
    // Taken before the limits are charged: a refused request must not use them up.
    if (this.pinning >= ARTICLE_PINS_MAX)
      throw new ServiceUnavailableException(
        'Too many articles are being published. Keep your draft and try again shortly.',
      );
    this.pinning++;
    let cid: string;
    try {
      await this.chargeLimits(owner, cids);
      cid = await this.storage.pin(
        [
          { name: 'article.md', data: markdown },
          {
            name: 'manifest.json',
            data: Buffer.from(JSON.stringify(manifest)),
          },
        ],
        owner,
      );
    } finally {
      this.pinning--;
    }
    // Do not hold database locks during IPFS I/O or retain images on a failed pin.
    // Check again under lock in case cleanup started while we were pinning.
    if (cids.length) await this.retain(owner, cids);
    const reference = articleReference(cid);
    return {
      cid,
      reference,
      content: articlePostContent(title, excerptFromMarkdown(body)),
      media: [
        reference,
        ...(cover ? [cover] : []),
        ...(manifest.supersedes
          ? [articleEditMarker(manifest.supersedes)]
          : []),
      ],
      manifest,
    };
  }

  private async chargeLimits(owner: string, cids: string[]) {
    await this.auth.rate(
      `article-documents:${owner}`,
      ARTICLE_DOCUMENTS_PER_HOUR,
      3600,
    );
    await this.auth.rate(
      `article-documents:daily:${owner}`,
      ARTICLE_DOCUMENTS_PER_DAY,
      86400,
    );
    if (cids.length) await this.checkImages(owner, cids);
    // Last, so that a refused request uses up nothing the others share.
    await this.auth.rate(
      'article-documents:global',
      ARTICLE_DOCUMENTS_PER_DAY_TOTAL,
      86400,
    );
  }

  private async checkImages(
    owner: string,
    cids: string[],
    transaction?: EntityManager,
  ) {
    const rows = await (transaction ?? this.db).query(
      `SELECT cid FROM profile_media_assets WHERE scope=$1 AND address=$2
        AND role='post' AND cid=ANY($3::text[]) AND ready
        AND screen_policy=$4 AND screen_status IN ('no_flags','review','blocked')
        AND cleanup_requested_at IS NULL AND deleted_at IS NULL
        ORDER BY cid ${transaction ? 'FOR UPDATE' : ''}`,
      [this.media.scope, owner, cids, IMAGE_POLICY],
    );
    if (rows.length !== cids.length)
      throw new BadRequestException(
        'Choose your images again; one is not yours or no longer available.',
      );
  }

  /** Same rule as post attachments: ready images of this wallet, kept from now on. */
  private async retain(owner: string, cids: string[]) {
    await this.db.transaction(async (db) => {
      await this.checkImages(owner, cids, db);
      await db.query(
        `UPDATE profile_media_assets SET last_linked_at=coalesce(last_linked_at,now())
        WHERE scope=$1 AND address=$2 AND role='post' AND cid=ANY($3::text[])`,
        [this.media.scope, owner, cids],
      );
    });
  }
}
