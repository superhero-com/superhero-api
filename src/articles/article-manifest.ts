import { BadRequestException, NotFoundException } from '@nestjs/common';
import { isUtf8 } from 'node:buffer';
import {
  imageReference,
  parseImageReference,
} from '@/profile-media/image-reference';
import { markdownImages } from './article-reference';
import { sha256, type ArticleFile } from './article-storage.service';
import {
  ARTICLE_TITLE_MAX,
  ARTICLE_IMAGES_MAX,
  ARTICLE_BODY_MAX_BYTES,
  ARTICLE_LANGUAGE_PATTERN,
} from './articles.constants';
import { cleanText } from './articles.text';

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
    body: {
      name: fields.body.name,
      bytes: fields.body.bytes,
      sha256: fields.body.sha256,
    },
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

export function articleImages(body: string, inputCover?: string | null) {
  const { cids, invalid } = markdownImages(body);
  if (invalid.length)
    throw new BadRequestException(
      'Upload every image to Superhero; other image sources are not allowed.',
    );
  let cover: string | null = null;
  if (inputCover) {
    const image = parseImageReference(inputCover);
    if (!image)
      throw new BadRequestException('Covers must be uploaded to Superhero.');
    cover = imageReference(image.cid);
    if (!cids.includes(image.cid)) cids.unshift(image.cid);
  }
  if (cids.length > ARTICLE_IMAGES_MAX)
    throw new BadRequestException(
      `An article can use up to ${ARTICLE_IMAGES_MAX} images.`,
    );
  return { cids, cover };
}

/** Check the same document format for the signed media service and direct Kubo reads. */
export function readDocument(
  files: Record<ArticleFile['name'], Buffer>,
  network: string,
) {
  const markdown = files['article.md'];
  const json = files['manifest.json'];
  const invalid = () => new NotFoundException('Article not found');
  if (
    !isUtf8(json) ||
    !isUtf8(markdown) ||
    markdown.length > ARTICLE_BODY_MAX_BYTES
  )
    throw invalid();
  const body = markdown.toString('utf8');
  let manifest: ArticleManifest;
  try {
    manifest = JSON.parse(json.toString('utf8'));
  } catch {
    throw invalid();
  }
  if (
    manifest?.version !== 1 ||
    manifest.kind !== 'superhero-article' ||
    manifest.network !== network ||
    typeof manifest.owner !== 'string' ||
    (manifest.supersedes !== null && typeof manifest.supersedes !== 'string') ||
    typeof manifest.title !== 'string' ||
    !manifest.title.trim() ||
    manifest.title.length > ARTICLE_TITLE_MAX ||
    (manifest.language !== null &&
      (typeof manifest.language !== 'string' ||
        !ARTICLE_LANGUAGE_PATTERN.test(manifest.language))) ||
    manifest.body?.name !== 'article.md' ||
    !body.trim() ||
    manifest.body.bytes !== markdown.length ||
    manifest.body.sha256 !== sha256(markdown) ||
    !Array.isArray(manifest.images)
  )
    throw invalid();

  let images: ReturnType<typeof articleImages>;
  try {
    images = articleImages(body, manifest.cover);
  } catch (error) {
    if (error instanceof BadRequestException) throw invalid();
    throw error;
  }
  if (
    manifest.cover !== images.cover ||
    manifest.images.length !== images.cids.length ||
    images.cids.some((cid, i) => manifest.images[i] !== cid)
  )
    throw invalid();
  // Documents stay in memory, where unchecked fields can take 13 times their size.
  return { body, manifest: buildManifest(manifest) };
}
