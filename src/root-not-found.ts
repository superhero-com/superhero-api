import { INestApplication } from '@nestjs/common';
import type { Request, Response } from 'express';

/**
 * Nest 12 mounts its JSON 404 only under the global prefix, so any other path
 * (and a request a handler rewrote before calling `next()`, as Bull Board's
 * does) reaches Express's HTML page. Register after `app.init()` so every route
 * and Nest's own handlers run first.
 */
export function registerRootNotFoundHandler(app: INestApplication): void {
  app.use((req: Request, res: Response) => {
    res.status(404).json({
      message: `Cannot ${req.method} ${req.originalUrl}`,
      error: 'Not Found',
      statusCode: 404,
    });
  });
}
