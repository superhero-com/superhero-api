import {
  BadRequestException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ProfileMediaAuth } from '@/profile-media/profile-media-auth.service';
import { ProfileMediaDatabase } from '@/profile-media/profile-media-database.service';
import {
  PROFILE_MEDIA_CONFIG,
  ProfileMediaConfig,
} from '@/profile-media/profile-media.config';
import {
  imageReference,
  parseImageReference,
} from '@/profile-media/image-reference';
import {
  articleEditMarker,
  articleReference,
  markdownImages,
} from './article-reference';
import { ArticleStorage, sha256 } from './article-storage.service';
import { ArticlesReader } from './articles-reader.service';
import {
  ARTICLE_BODY_MAX_BYTES,
  ARTICLE_DOCUMENTS_PER_HOUR,
  ARTICLE_IMAGES_MAX,
  ARTICLE_TITLE_MAX,
  articlePostContent,
} from './articles.constants';
import { byteLength, cleanText, excerptFromMarkdown } from './articles.text';
import { ArticleDocumentDto } from './dto/article.dto';

/** What `manifest.json` holds. Key order is fixed so the bytes are stable. */
export interface ArticleManifest {
  version: 1;
  kind: 'superhero-article';
  network: string;
  owner: string;
  title: string;
  language: string | null;
  cover: string | null;
  images: string[];
  body: { name: 'article.md'; bytes: number; sha256: string };
  supersedes: string | null;
}

export function buildManifest(
  fields: Omit<ArticleManifest, 'version' | 'kind'>,
) {
  const manifest: ArticleManifest = {
    version: 1,
    kind: 'superhero-article',
    network: fields.network,
    owner: fields.owner,
    title: fields.title,
    language: fields.language,
    cover: fields.cover,
    images: fields.images,
    body: fields.body,
    supersedes: fields.supersedes,
  };
  return manifest;
}

export function cleanTitle(value: string): string {
  const title = cleanText(value).replace(/\s+/g, ' ').trim();
  if (!title) throw new BadRequestException('Add a title.');
  if (title.length > ARTICLE_TITLE_MAX)
    throw new BadRequestException(
      `The title can be up to ${ARTICLE_TITLE_MAX} characters.`,
    );
  return title;
}

/**
 * Builds and pins the article document before the writer signs the post.
 * The images it uses must be the writer's own uploaded post images; they are
 * retained here exactly like post attachments, so cleanup never removes an
 * image an article on chain points to.
 */
@Injectable()
export class ArticleDocuments {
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
    const { cids, invalid } = markdownImages(body);
    if (invalid.length)
      throw new BadRequestException(
        'Upload every image to Superhero; other image sources are not allowed.',
      );
    let cover: string | null = null;
    if (input.cover) {
      const image = parseImageReference(input.cover);
      if (!image)
        throw new BadRequestException('Covers must be uploaded to Superhero.');
      cover = imageReference(image.cid);
      if (!cids.includes(image.cid)) cids.unshift(image.cid);
    }
    if (cids.length > ARTICLE_IMAGES_MAX)
      throw new BadRequestException(
        `An article can use up to ${ARTICLE_IMAGES_MAX} images.`,
      );
    if (input.supersedes)
      await this.reader.assertEditable(input.supersedes, owner);
    if (!(await this.storage.healthy()))
      throw new ServiceUnavailableException(
        'Article storage is unavailable. Keep your draft and try again later.',
      );
    await this.auth.rate(
      `article-documents:${owner}`,
      ARTICLE_DOCUMENTS_PER_HOUR,
      3600,
    );
    if (cids.length) await this.retain(owner, cids);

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
    const cid = await this.storage.pin(
      [
        { name: 'article.md', data: markdown },
        { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
      ],
      owner,
    );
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

  /** Same rule as post attachments: ready images of this wallet, kept from now on. */
  private async retain(owner: string, cids: string[]) {
    await this.db.transaction(async (db) => {
      const rows = await db.query(
        `SELECT cid FROM profile_media_assets WHERE scope=$1 AND address=$2
        AND role='post' AND cid=ANY($3::text[]) AND ready
        AND cleanup_requested_at IS NULL AND deleted_at IS NULL
        ORDER BY cid FOR UPDATE`,
        [this.media.scope, owner, cids],
      );
      if (rows.length !== cids.length)
        throw new BadRequestException(
          'Choose your images again; one is not yours or no longer available.',
        );
      await db.query(
        `UPDATE profile_media_assets SET last_linked_at=coalesce(last_linked_at,now())
        WHERE scope=$1 AND address=$2 AND role='post' AND cid=ANY($3::text[])`,
        [this.media.scope, owner, cids],
      );
    });
  }
}
