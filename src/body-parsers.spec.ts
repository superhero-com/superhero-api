import { Body, Controller, Param, Patch, Post } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ARTICLE_JSON_LIMIT } from './articles/articles-body-parser';
import { ARTICLE_BODY_MAX_BYTES } from './articles/articles.constants';
import { registerBodyParsers } from './body-parsers';

const size = (body: unknown) => ({
  type: typeof body,
  bytes: Buffer.byteLength(JSON.stringify(body ?? null)),
});

@Controller('articles')
class ArticlesStub {
  @Post()
  create(@Body() body: unknown) {
    return size(body);
  }

  @Patch(':id')
  update(@Param('id') _id: string, @Body() body: unknown) {
    return size(body);
  }

  @Post('auth/challenge')
  challenge(@Body() body: unknown) {
    return size(body);
  }
}

@Controller()
class OtherRoutesStub {
  @Post('echo')
  echo(@Body() body: unknown) {
    return size(body);
  }

  @Post('shorts/internal/jobs')
  shorts(@Body() body: unknown) {
    return size(body);
  }

  @Post('analytics/journey/events')
  journey(@Body() body: unknown) {
    return { type: typeof body };
  }
}

describe('registerBodyParsers', () => {
  let app: NestExpressApplication;
  const server = () => app.getHttpServer();
  const padded = (bytes: number) => ({ text: 'x'.repeat(bytes) });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ArticlesStub, OtherRoutesStub],
    }).compile();
    // The same options and order as main.ts.
    app = moduleRef.createNestApplication<NestExpressApplication>({
      rawBody: true,
      bodyParser: false,
      logger: false,
    });
    app.setGlobalPrefix('api');
    registerBodyParsers(app);
    await app.init();
  });

  afterAll(() => app?.close());

  it('takes a full-size article whose JSON doubles in size', async () => {
    const body = { title: 'T', body: '"\n'.repeat(ARTICLE_BODY_MAX_BYTES / 2) };
    const res = await request(server())
      .post('/api/articles')
      .send(body)
      .expect(201);
    expect(res.body.bytes).toBeGreaterThan(2 * ARTICLE_BODY_MAX_BYTES);
    await request(server())
      .patch('/api/articles/some-id?draft=1')
      .send(body)
      .expect(200);
  });

  it('refuses an article body over the encoded limit', async () => {
    await request(server())
      .post('/api/articles')
      .send(padded(ARTICLE_JSON_LIMIT))
      .expect(413);
  });

  it.each([
    ['article sign-in', '/api/articles/auth/challenge'],
    ['other JSON routes', '/api/echo'],
  ])('keeps the 100 kB limit on %s', async (_name, path) => {
    const res = await request(server())
      .post(path)
      .send(padded(90_000))
      .expect(201);
    expect(res.body.type).toBe('object');
    await request(server()).post(path).send(padded(110_000)).expect(413);
  });

  it('keeps the 100 kB limit on article writes that are not JSON', async () => {
    await request(server())
      .post('/api/articles')
      .type('form')
      .send({ body: 'x'.repeat(110_000) })
      .expect(413);
  });

  it('still parses form bodies', async () => {
    const res = await request(server())
      .post('/api/echo')
      .type('form')
      .send({ a: '1' })
      .expect(201);
    expect(res.body.type).toBe('object');
  });

  it('keeps the 2 MB limit on Shorts internal JSON', async () => {
    await request(server())
      .post('/api/shorts/internal/jobs')
      .send(padded(1_500_000))
      .expect(201);
  });

  it('leaves the journey ingest body as raw text, even when it is not JSON', async () => {
    const res = await request(server())
      .post('/api/analytics/journey/events')
      .set('Content-Type', 'application/json')
      .send('{not json')
      .expect(201);
    expect(res.body.type).toBe('string');
  });
});
