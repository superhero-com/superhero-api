import {
  All,
  Controller,
  Get,
  INestApplication,
  Next,
  Req,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request } from 'express';
import request from 'supertest';
import { registerRootNotFoundHandler } from './root-not-found';

@Controller('things')
class ThingsController {
  @Get()
  list() {
    return ['one'];
  }

  // Same hand-off as the Bull Board controller: strip the mount path, then
  // let the next layer answer.
  @All('board/*path')
  board(@Req() req: Request, @Next() next: NextFunction) {
    req.url = req.url.replace('/api/things/board', '') || '/';
    next();
  }
}

describe('registerRootNotFoundHandler', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ThingsController],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
    registerRootNotFoundHandler(app);
  });

  afterAll(async () => {
    await app.close();
  });

  const notFound = (method: string, url: string) => ({
    message: `Cannot ${method} ${url}`,
    error: 'Not Found',
    statusCode: 404,
  });

  it('keeps matched routes working', async () => {
    await request(app.getHttpServer()).get('/api/things').expect(200, ['one']);
  });

  it('answers JSON for paths outside the global prefix', async () => {
    await request(app.getHttpServer())
      .get('/elsewhere?x=1')
      .expect('content-type', /application\/json/)
      .expect(404, notFound('GET', '/elsewhere?x=1'));
  });

  it('answers JSON when a handler rewrote the URL and passed the request on', async () => {
    await request(app.getHttpServer())
      .post('/api/things/board/missing')
      .expect('content-type', /application\/json/)
      .expect(404, notFound('POST', '/api/things/board/missing'));
  });

  it('leaves the prefixed 404 to Nest', async () => {
    await request(app.getHttpServer())
      .get('/api/missing')
      .expect(404, notFound('GET', '/api/missing'));
  });
});
