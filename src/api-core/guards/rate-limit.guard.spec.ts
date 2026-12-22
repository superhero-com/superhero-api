import { Controller, Get, UseGuards } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { RateLimitGuard } from './rate-limit.guard';

@Controller()
@UseGuards(RateLimitGuard)
class LimitedController {
  @Get('items/:id')
  item() {
    return 'item';
  }

  @Get('other')
  other() {
    return 'other';
  }
}

describe('RateLimitGuard', () => {
  let app: NestExpressApplication;

  /** The statuses of `times` requests in a row. */
  const hit = async (times: number, path = '/items/1', forwardedFor = '') => {
    const statuses: number[] = [];
    for (let i = 0; i < times; i++) {
      const response = await request(app.getHttpServer())
        .get(path)
        .set('X-Forwarded-For', forwardedFor);
      statuses.push(response.status);
    }
    return statuses;
  };
  const allowed = (times: number) => Array(times).fill(200);

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      controllers: [LimitedController],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>();
    await app.init();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  it('refuses the eleventh request in a minute and says when to come back', async () => {
    expect(await hit(10)).toEqual(allowed(10));

    const { status, body } = await request(app.getHttpServer()).get('/items/1');

    expect(status).toBe(429);
    expect(body.message).toContain('10 requests per minute');
    expect(body.retryAfter).toBeGreaterThan(50);
    expect(body.retryAfter).toBeLessThanOrEqual(60);
  });

  it('counts a route as one, whatever its parameters, and others apart', async () => {
    await hit(10, '/items/1');

    expect(await hit(1, '/items/2')).toEqual([429]);
    expect(await hit(1, '/other')).toEqual([200]);
  });

  it('starts over after a minute, not earlier', async () => {
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    await hit(10);

    now.mockReturnValue(start + 59_000);
    expect(await hit(1)).toEqual([429]);
    now.mockReturnValue(start + 60_001);
    expect(await hit(11)).toEqual([...allowed(10), 429]);
  });

  it('ignores a client that claims another address', async () => {
    await hit(10, '/items/1', '203.0.113.1');

    expect(await hit(1, '/items/1', '203.0.113.2')).toEqual([429]);
  });

  it('tells clients apart behind a trusted proxy', async () => {
    app.set('trust proxy', 1);
    await hit(10, '/items/1', '203.0.113.1');

    expect(await hit(1, '/items/1', '203.0.113.1')).toEqual([429]);
    expect(await hit(1, '/items/1', '203.0.113.2')).toEqual([200]);
  });
});
