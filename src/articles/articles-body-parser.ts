import type { IncomingMessage } from 'node:http';
import { ARTICLE_BODY_MAX_BYTES } from './articles.constants';

/**
 * JSON spends at most 6 bytes on one body byte (`\u0001`), so no encoding of a
 * valid article is refused here; 16 KiB covers the other fields. The service
 * still checks the decoded body against `ARTICLE_BODY_MAX_BYTES`.
 */
export const ARTICLE_JSON_LIMIT = ARTICLE_BODY_MAX_BYTES * 6 + 16 * 1024;

/** `POST /api/articles` and `PATCH /api/articles/:id`, the routes that carry a body. */
export function isArticleWrite(request: IncomingMessage): boolean {
  const path = request.url?.split('?')[0] ?? '';
  return (
    (request.method === 'POST' && /^\/api\/articles\/?$/.test(path)) ||
    (request.method === 'PATCH' && /^\/api\/articles\/[^/]+\/?$/.test(path))
  );
}
