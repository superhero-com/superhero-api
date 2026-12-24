import type { IncomingMessage } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  ARTICLE_JSON_LIMIT,
  isArticleWrite,
} from './articles/articles-body-parser';
import {
  JOURNEY_INGEST_PATH,
  journeyIngestBodyHandlers,
} from './journey/journey-body-parser';

const isJson = (request: IncomingMessage) =>
  request.headers['content-type']?.split(';')[0].trim().toLowerCase() ===
  'application/json';

/**
 * The app is created with `bodyParser: false`, so these are its only parsers.
 * A parser skips a request an earlier one has read, so route-specific parsers
 * come first and the app-wide 100 kB limits last.
 */
export function registerBodyParsers(app: NestExpressApplication): void {
  // The anonymous journey ingest reads its own raw body (beacons are
  // text/plain) and must answer 204 even for garbage.
  app.use(JOURNEY_INGEST_PATH, ...journeyIngestBodyHandlers());
  app.useBodyParser('json', {
    limit: '2mb',
    strict: true,
    inflate: false,
    type: (request) =>
      request.url?.startsWith('/api/shorts/internal/') === true &&
      request.headers['content-type']?.split(';')[0].trim() ===
        'application/json',
  });
  // Long Markdown bodies; sign-in and every other route keep 100 kB.
  app.useBodyParser('json', {
    limit: ARTICLE_JSON_LIMIT,
    strict: true,
    type: (request) => isArticleWrite(request) && isJson(request),
  });
  app.useBodyParser('json', { limit: '100kb' });
  app.useBodyParser('urlencoded', { extended: true, limit: '100kb' });
}
