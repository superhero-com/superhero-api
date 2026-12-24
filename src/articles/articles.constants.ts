/**
 * The articles contract shared by the controller, services and tests. The web
 * client (`src/features/articles` in superhero) uses the same limits and
 * builds the same post, so change both sides together. See
 * ARTICLES-ONCHAIN.md.
 */
export const ARTICLE_TITLE_MAX = 120;
export const ARTICLE_BODY_MAX_BYTES = 100_000;
export const ARTICLE_EXCERPT_MAX = 280;
/** Cover plus inline images one article may use. */
export const ARTICLE_IMAGES_MAX = 20;
/** `article.md` plus `manifest.json`. */
export const ARTICLE_DOCUMENT_MAX_BYTES = 128 * 1024;
export const ARTICLE_LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

export const ARTICLE_LIST_DEFAULT_LIMIT = 20;
export const ARTICLE_LIST_MAX_LIMIT = 50;

/**
 * Documents read from IPFS at once. Reads share the media host's 8 connections
 * with image and video uploads and may hang for 20 seconds.
 */
export const ARTICLE_READS_MAX = 4;
/**
 * A failed read is not tried again for this many times as long as it took: a
 * document that hangs rarely holds a connection, a short outage is over at once.
 */
export const ARTICLE_READ_RETRY_FACTOR = 3;
/** Documents pinned at once, over the same connections. A pin may hang for 100 seconds. */
export const ARTICLE_PINS_MAX = 2;

/** Documents one wallet may pin per hour and per UTC day. */
export const ARTICLE_DOCUMENTS_PER_HOUR = 30;
export const ARTICLE_DOCUMENTS_PER_DAY = 40;
/** Documents are never unpinned, so this bounds storage to 100 MB a UTC day. */
export const ARTICLE_DOCUMENTS_PER_DAY_TOTAL = 1000;

/** The on-chain post text: the title, then the excerpt. */
export const articlePostContent = (title: string, excerpt: string) =>
  excerpt ? `${title}\n\n${excerpt}` : title;
