/**
 * The articles contract shared by the controller, service, DTOs and tests.
 * The web client (`src/features/articles` in superhero) uses the same limits
 * and the same sign-in message, so change both sides together.
 */
export const ARTICLE_TITLE_MAX = 120;
export const ARTICLE_BODY_MAX_BYTES = 100_000;
export const ARTICLE_EXCERPT_MAX = 280;
export const ARTICLE_COVER_URL_MAX = 2048;
export const ARTICLE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const ARTICLE_POST_ID_PATTERN = /^\d{1,20}_v[1-9]$/;
export const ARTICLE_LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

export const ARTICLE_STATUSES = ['draft', 'published', 'hidden'] as const;
export type ArticleStatus = (typeof ARTICLE_STATUSES)[number];
/** Writers move between these two; `hidden` is set by moderation only. */
export const ARTICLE_WRITER_STATUSES = ['draft', 'published'] as const;
export type ArticleWriterStatus = (typeof ARTICLE_WRITER_STATUSES)[number];

/** `GET /api/articles?status=`: drafts only for the signed-in writer. */
export const ARTICLE_LIST_STATUSES = ['published', 'draft'] as const;
export type ArticleListStatus = (typeof ARTICLE_LIST_STATUSES)[number];

export const ARTICLE_LIST_DEFAULT_LIMIT = 20;
export const ARTICLE_LIST_MAX_LIMIT = 50;

/** New articles one address may create per hour. */
export const ARTICLE_CREATE_PER_HOUR = 20;

export const ARTICLE_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const ARTICLE_SESSION_TTL_MS = 30 * 60 * 1000;
export const ARTICLE_CHALLENGE_ID_PATTERN = /^[a-f0-9]{48}$/;
export const ARTICLE_TOKEN_PATTERN = /^Bearer ([a-f0-9]{64})$/;

/** The exact text the writer signs. The client rebuilds it and refuses anything else. */
export function articleSignInMessage(
  origin: string,
  address: string,
  nonce: string,
  expiresAt: number,
): string {
  return [
    'Superhero articles',
    `Origin: ${origin}`,
    `Address: ${address}`,
    `Nonce: ${nonce}`,
    `Expires: ${new Date(expiresAt).toISOString()}`,
    'Allow saving, publishing and deleting your articles for 30 minutes. No tokens are transferred.',
  ].join('\n');
}
