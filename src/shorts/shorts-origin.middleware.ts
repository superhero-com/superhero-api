import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { ShortsAuthService } from './shorts-auth.service';

/** Every website may sign in; each challenge and session stays origin-bound. */
@Injectable()
export class ShortsOriginMiddleware implements NestMiddleware {
  constructor(private readonly auth: ShortsAuthService) {}

  use(request: Request, _response: Response, next: NextFunction) {
    const origin =
      request.get('origin') ||
      process.env.SHORTS_WEB_ORIGIN ||
      `${request.protocol}://${request.get('host')}`;
    return this.auth.withOrigin(origin, next);
  }
}
