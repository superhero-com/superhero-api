/**
 * The journey analytics against a REAL PostgreSQL and a REAL HTTP server.
 *
 * Covers what a mocked test cannot: the migration SQL, the funnel and page
 * flow statements on fixed fixtures, the raw-body ingest path (text/plain
 * beacons must not be 400'd by the app-wide parsers), the always-204 contract,
 * the operator login on every dashboard route, route ordering against a
 * catch-all `/analytics/:x` route, and whether the dashboard template renders.
 */
import {
  Controller,
  Get,
  INestApplication,
  Param,
  Post,
  ValidationPipe,
} from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { readFileSync } from 'fs';
import hbs from 'hbs';
import { join } from 'path';
import request from 'supertest';
import { DataSource } from 'typeorm';

import {
  findPostgresBinDir,
  startPostgres,
  PostgresHandle,
} from '@/test/reward-e2e/postgres';
import { AppModule } from '@/app.module';
import { AnalyticsModule } from '@/analytics/analytics.module';
import { AffiliationDashboardAdmin } from '@/affiliation/entities/affiliation-dashboard-admin.entity';
import { AffiliationDashboardSession } from '@/affiliation/entities/affiliation-dashboard-session.entity';
import { AffiliationDashboardAuthService } from '@/affiliation/services/affiliation-dashboard-auth.service';
import { AffiliationAnalyticsGuard } from '@/affiliation/guards/affiliation-analytics.guard';
import { AffiliationDashboardAuth1718900000034 } from '@/migrations/1718900000034-AffiliationDashboardAuth';
import { JourneyEvents1718900000040 } from '@/migrations/1718900000040-JourneyEvents';
import { JourneyEvent } from './entities/journey-event.entity';
import {
  JOURNEY_INGEST_PATH,
  journeyIngestBodyHandlers,
} from './journey-body-parser';
import { JourneyIngestBuffer } from './journey-ingest.buffer';
import { ENTRY_PAGES_LIMIT } from './journey-paths';
import { JourneyQueryService } from './journey-query.service';
import { resolveJourneyRange } from './journey-range';
import { JourneyRateLimiter } from './journey-rate-limiter';
import { JourneyRetentionService } from './journey-retention.service';
import { JOURNEY_FUNNELS, JOURNEY_LIMITS } from './journey.constants';
import {
  JourneyDashboardController,
  JourneyIngestController,
} from './journey.controller';
import { JourneyModule } from './journey.module';

const binDir = findPostgresBinDir();
const describeWithDb = binDir ? describe : describe.skip;

/** Stands in for any future `/analytics/:something` route. */
@Controller('analytics')
class CatchAllAnalyticsController {
  @Get(':id/:sub')
  getAny(@Param('id') id: string) {
    return { caughtBy: 'catch-all', id };
  }

  @Post(':id/:sub')
  postAny() {
    return { caughtBy: 'catch-all' };
  }
}

const NAVIGATE = { 'sec-fetch-mode': 'navigate', accept: 'text/html' };
const FETCH = { 'sec-fetch-mode': 'cors', accept: 'application/json' };

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';

describe('journey route order', () => {
  it('registers JourneyModule before AnalyticsModule in AppModule', () => {
    const imports: unknown[] = Reflect.getMetadata('imports', AppModule);
    const journey = imports.indexOf(JourneyModule);
    const analytics = imports.indexOf(AnalyticsModule);
    expect(journey).toBeGreaterThanOrEqual(0);
    expect(journey).toBeLessThan(analytics);
  });

  it('guards the whole dashboard controller and leaves ingest public', () => {
    expect(
      Reflect.getMetadata('__guards__', JourneyDashboardController),
    ).toContain(AffiliationAnalyticsGuard);
    expect(
      Reflect.getMetadata('__guards__', JourneyIngestController),
    ).toBeUndefined();
    expect(
      Reflect.getMetadata(
        '__guards__',
        JourneyIngestController.prototype.ingest,
      ),
    ).toBeUndefined();
  });
});

describeWithDb('journey analytics (real DB + HTTP)', () => {
  let pg: PostgresHandle | null = null;
  let ds: DataSource;
  let app: INestApplication;
  let buffer: JourneyIngestBuffer;
  let queries: JourneyQueryService;
  let auth: AffiliationDashboardAuthService;

  beforeAll(async () => {
    pg = await startPostgres(binDir as string);
    ds = new DataSource({
      type: 'postgres',
      url: pg.url,
      entities: [
        JourneyEvent,
        AffiliationDashboardAdmin,
        AffiliationDashboardSession,
      ],
      migrations: [
        AffiliationDashboardAuth1718900000034,
        JourneyEvents1718900000040,
      ],
      synchronize: false,
    });
    await ds.initialize();
    await ds.runMigrations();

    const moduleRef = await Test.createTestingModule({
      controllers: [
        JourneyIngestController,
        JourneyDashboardController,
        CatchAllAnalyticsController,
      ],
      providers: [
        JourneyIngestBuffer,
        JourneyQueryService,
        JourneyRateLimiter,
        JourneyRetentionService,
        AffiliationDashboardAuthService,
        { provide: getDataSourceToken(), useValue: ds },
        {
          provide: getRepositoryToken(JourneyEvent),
          useValue: ds.getRepository(JourneyEvent),
        },
        {
          provide: getRepositoryToken(AffiliationDashboardAdmin),
          useValue: ds.getRepository(AffiliationDashboardAdmin),
        },
        {
          provide: getRepositoryToken(AffiliationDashboardSession),
          useValue: ds.getRepository(AffiliationDashboardSession),
        },
      ],
    }).compile();

    buffer = moduleRef.get(JourneyIngestBuffer);
    queries = moduleRef.get(JourneyQueryService);
    auth = moduleRef.get(AffiliationDashboardAuthService);

    const nest = moduleRef.createNestApplication<NestExpressApplication>();
    // Mirror main.ts: prefix, the route-scoped raw body reader, the strict
    // global ValidationPipe, and the Handlebars layout.
    nest.setGlobalPrefix('api');
    // As with TRUST_PROXY set, so a test can pose as another client IP.
    nest.set('trust proxy', 'loopback');
    nest.use(JOURNEY_INGEST_PATH, ...journeyIngestBodyHandlers());
    nest.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    const viewsDir = join(__dirname, '..', '..', 'views');
    nest.setBaseViewsDir(viewsDir);
    nest.setViewEngine('hbs');
    hbs.handlebars.registerPartial(
      'main-layout',
      readFileSync(join(viewsDir, 'main-layout.hbs'), 'utf8'),
    );
    hbs.handlebars.registerHelper('eq', (a: unknown, b: unknown) => a === b);
    app = nest;
    await app.init();
  }, 90000);

  afterAll(async () => {
    await app?.close();
    await ds?.destroy();
    pg?.stop();
  });

  beforeEach(async () => {
    // Drop anything a previous test left buffered BEFORE truncating, or a late
    // flush would write it into this test's fixtures.
    (buffer as any).rows = [];
    await buffer.flush();
    await ds.query('TRUNCATE journey_events');
  });

  const server = () => app.getHttpServer();
  const insert = async (rows: [string, string, string, string][]) => {
    await ds
      .createQueryBuilder()
      .insert()
      .into(JourneyEvent)
      .values(
        rows.map(([anon_id, event, page, at]) => ({
          anon_id,
          event,
          page,
          occurred_at: new Date(at),
        })),
      )
      .execute();
  };

  describe('migration', () => {
    it('creates exactly the agreed columns and indexes', async () => {
      const columns = await ds.query(
        `SELECT column_name, data_type, is_nullable, column_default
           FROM information_schema.columns
          WHERE table_name = 'journey_events' ORDER BY ordinal_position`,
      );
      expect(columns.map((c: any) => c.column_name)).toEqual([
        'id',
        'anon_id',
        'event',
        'page',
        'occurred_at',
        'received_at',
      ]);
      const indexes = await ds.query(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'journey_events' ORDER BY indexname`,
      );
      expect(indexes.map((i: any) => i.indexname)).toEqual(
        expect.arrayContaining([
          'IDX_JOURNEY_EVENTS_OCCURRED_AT',
          'IDX_JOURNEY_EVENTS_EVENT_OCCURRED_AT',
          'IDX_JOURNEY_EVENTS_ANON_OCCURRED_AT',
        ]),
      );
    });
  });

  describe('ingest (public)', () => {
    const payload = (events: unknown[], a = A) =>
      JSON.stringify({ v: 1, a, e: events });

    it('accepts a text/plain beacon, answers 204 with no body or cookie, and writes on flush', async () => {
      const now = Date.now();
      const response = await request(server())
        .post('/api/analytics/journey/events')
        .set('Content-Type', 'text/plain;charset=UTF-8')
        .send(
          payload([
            { n: 'page_view', p: '/users/:address', t: now - 2000 },
            { n: 'profile_view', p: '/users/:address', t: now - 1000 },
          ]),
        )
        .expect(204);
      expect(response.text).toBe('');
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(buffer.size).toBe(2);

      await buffer.flush();
      const rows = await ds.query(
        `SELECT anon_id, event, page FROM journey_events ORDER BY occurred_at`,
      );
      expect(rows).toEqual([
        { anon_id: A, event: 'page_view', page: '/users/:address' },
        { anon_id: A, event: 'profile_view', page: '/users/:address' },
      ]);
    });

    it('accepts application/json too', async () => {
      await request(server())
        .post('/api/analytics/journey/events')
        .set('Content-Type', 'application/json')
        .send(payload([{ n: 'wallet_connected', p: '/', t: Date.now() }]))
        .expect(204);
      expect(buffer.size).toBe(1);
    });

    it.each([
      ['malformed JSON', 'text/plain', '{"v":1,"a":'],
      ['malformed JSON as application/json', 'application/json', '{"v":1,'],
      ['an unknown body type', 'application/x-www-form-urlencoded', 'a=b'],
      ['an empty body', 'text/plain', ''],
      [
        'only unknown events',
        'text/plain',
        payload([{ n: 'login_password', p: '/', t: Date.now() }]),
      ],
      [
        'a bad id',
        'text/plain',
        payload([{ n: 'page_view', p: '/', t: Date.now() }], 'not-a-uuid'),
      ],
    ])('answers 204 and buffers nothing for %s', async (_name, type, body) => {
      const response = await request(server())
        .post('/api/analytics/journey/events')
        .set('Content-Type', type)
        .send(body)
        .expect(204);
      expect(response.text).toBe('');
      expect(buffer.size).toBe(0);
    });

    it('answers 204 to a body over 16 KB and drops it', async () => {
      const big = payload([
        { n: 'page_view', p: '/' + 'a'.repeat(20000), t: Date.now() },
      ]);
      await request(server())
        .post('/api/analytics/journey/events')
        .set('Content-Type', 'text/plain')
        .send(big)
        .expect(204);
      expect(buffer.size).toBe(0);
    });

    it('rewrites a page carrying an address to (other) before it is stored', async () => {
      await request(server())
        .post('/api/analytics/journey/events')
        .set('Content-Type', 'text/plain')
        .send(
          payload([
            {
              n: 'profile_view',
              p: '/users/ak_2swhLkgBPeeADxVTAVCJnZLY5NZtCFiM93JxsEaMuC59euuFRQ',
              t: Date.now(),
            },
          ]),
        )
        .expect(204);
      await buffer.flush();
      const [row] = await ds.query(`SELECT page FROM journey_events`);
      expect(row.page).toBe('(other)');
    });

    it('caps the events stored per client IP each minute, still answering 204', async () => {
      // Keep the current window open; a rollover mid-loop would refill the bucket.
      (app.get(JourneyRateLimiter) as any).windowStart = Date.now();
      const cap = JOURNEY_LIMITS.MAX_EVENTS_PER_CLIENT_PER_MINUTE;
      const now = Date.now();
      const events = Array.from(
        { length: JOURNEY_LIMITS.MAX_EVENTS_PER_REQUEST },
        (_, i) => ({ n: 'page_view', p: '/', t: now - i }),
      );
      for (let i = 0; i < cap / events.length + 2; i++) {
        await request(server())
          .post('/api/analytics/journey/events')
          .set('Content-Type', 'text/plain')
          // Its own bucket, so the other tests' 127.0.0.1 allowance is untouched.
          .set('X-Forwarded-For', '203.0.113.7')
          .send(payload(events))
          .expect(204);
      }
      // Same browser from another IP: only that IP's bucket is full.
      await request(server())
        .post('/api/analytics/journey/events')
        .set('Content-Type', 'text/plain')
        .send(payload([{ n: 'page_view', p: '/', t: now }]))
        .expect(204);
      await buffer.flush();
      const rows = await ds.query(
        `SELECT anon_id, COUNT(*)::int AS count FROM journey_events GROUP BY anon_id ORDER BY anon_id`,
      );
      expect(rows).toEqual([{ anon_id: A, count: cap + 1 }]);
    });

    it('is not swallowed by a catch-all /analytics/:x/:y route', async () => {
      const response = await request(server())
        .post('/api/analytics/journey/events')
        .set('Content-Type', 'text/plain')
        .send(payload([{ n: 'page_view', p: '/', t: Date.now() }]));
      expect(response.status).toBe(204);
      expect(response.text).not.toContain('catch-all');
    });
  });

  describe('funnel math', () => {
    const funnel = JOURNEY_FUNNELS.find((f) => f.id === 'onboarding');
    const range = resolveJourneyRange(
      '2026-10-01',
      '2026-10-30',
      new Date('2026-10-30T12:00:00Z'),
    );

    it('counts a browser at a step only when the step comes AFTER the previous one', async () => {
      await insert([
        // A: full onboarding path, in order.
        [A, 'profile_view', '/users/:address', '2026-10-10T10:00:00Z'],
        [A, 'profile_edit_open', '/users/:address', '2026-10-10T10:00:10Z'],
        [A, 'claim_account_open', '/users/:address', '2026-10-10T10:01:00Z'],
        [A, 'x_connect_start', '/users/:address', '2026-10-10T10:02:00Z'],
        // B: clicked Edit BEFORE ever opening a profile -> stops at step 1.
        [B, 'profile_edit_open', '/users/:address', '2026-10-10T09:00:00Z'],
        [B, 'profile_view', '/users/:address', '2026-10-10T09:05:00Z'],
        // C: profile, Edit, then posted without claiming -> stops at step 2.
        [C, 'profile_view', '/users/:address', '2026-10-11T10:00:00Z'],
        [C, 'profile_edit_open', '/users/:address', '2026-10-11T10:00:30Z'],
        [C, 'post_created', '/', '2026-10-11T10:05:00Z'],
        // D: edit happened outside the range end -> not counted.
        [D, 'profile_view', '/users/:address', '2026-10-30T23:59:00Z'],
        [D, 'profile_edit_open', '/users/:address', '2026-10-31T00:01:00Z'],
      ]);

      const report = await queries.getFunnel(funnel, range);
      expect(report.steps.map((s) => s.count)).toEqual([4, 2, 1, 1]);
      expect(report.steps[1]).toMatchObject({
        lostFromPrevious: 2,
        pctLostFromPrevious: 50,
        pctOfStart: 50,
        // A took 10 s, C 30 s.
        medianSecondsFromPrevious: 20,
      });
      expect(report.topDropOffs[0]).toMatchObject({
        from: 'Profile page',
        to: 'Clicked Edit',
        lost: 2,
      });
      expect(report.eventsInRange).toBe(10);
    });

    it('matches the earliest qualifying step so a later repeat still counts', async () => {
      await insert([
        [A, 'profile_view', '/users/:address', '2026-10-10T10:00:00Z'],
        [A, 'profile_view', '/users/:address', '2026-10-12T10:00:00Z'],
        [A, 'profile_edit_open', '/users/:address', '2026-10-11T10:00:00Z'],
      ]);
      const report = await queries.getFunnel(funnel, range);
      expect(report.steps.map((s) => s.count).slice(0, 2)).toEqual([1, 1]);
    });

    it('counts a step recorded in the same millisecond as the previous one', async () => {
      await insert([
        [A, 'page_view', '/', '2026-10-10T10:00:00.000Z'],
        [A, 'wallet_connected', '/', '2026-10-10T10:00:00.000Z'],
        [A, 'token_created', '/trends/create', '2026-10-10T10:05:00.000Z'],
      ]);
      const report = await queries.getFunnel(
        JOURNEY_FUNNELS.find((f) => f.id === 'create'),
        range,
      );
      expect(report.steps.map((s) => s.count)).toEqual([1, 1, 1]);
    });

    it('token page funnel: Trade tab OR the buy form counts as the middle step', async () => {
      await insert([
        // A: opened the Trade tab (mobile), then bought.
        [A, 'token_view', '/trends/tokens/:tokenName', '2026-10-10T10:00:00Z'],
        [
          A,
          'token_tab_trade',
          '/trends/tokens/:tokenName',
          '2026-10-10T10:00:05Z',
        ],
        [
          A,
          'token_buy_done',
          '/trends/tokens/:tokenName',
          '2026-10-10T10:01:05Z',
        ],
        // B: started a buy in the side form (desktop), never finished.
        [B, 'token_view', '/trends/tokens/:tokenName', '2026-10-10T11:00:00Z'],
        [
          B,
          'token_buy_open',
          '/trends/tokens/:tokenName',
          '2026-10-10T11:00:10Z',
        ],
        // C: both; the earliest one is the match.
        [C, 'token_view', '/trends/tokens/:tokenName', '2026-10-10T12:00:00Z'],
        [
          C,
          'token_tab_trade',
          '/trends/tokens/:tokenName',
          '2026-10-10T12:00:20Z',
        ],
        [
          C,
          'token_buy_open',
          '/trends/tokens/:tokenName',
          '2026-10-10T12:00:30Z',
        ],
        [
          C,
          'token_buy_done',
          '/trends/tokens/:tokenName',
          '2026-10-10T12:00:40Z',
        ],
        // D: looked and left.
        [D, 'token_view', '/trends/tokens/:tokenName', '2026-10-10T13:00:00Z'],
      ]);
      const report = await queries.getFunnel(
        JOURNEY_FUNNELS.find((f) => f.id === 'token-page'),
        range,
      );
      expect(report.steps.map((s) => s.count)).toEqual([4, 3, 2]);
      expect(report.steps[1].events).toEqual([
        'token_tab_trade',
        'token_buy_open',
      ]);
      // A 5 s, B 10 s, C 20 s.
      expect(report.steps[1].medianSecondsFromPrevious).toBe(10);
      expect(report.topDropOffs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ from: 'Token page', lost: 1 }),
          expect.objectContaining({ from: 'Opened Trade or Buy', lost: 1 }),
        ]),
      );
    });

    it('returns zeros and eventsInRange 0 for an empty range', async () => {
      const report = await queries.getFunnel(funnel, range);
      expect(report.eventsInRange).toBe(0);
      expect(report.steps.every((s) => s.count === 0)).toBe(true);
      expect(report.topDropOffs).toEqual([]);
    });
  });

  describe('page flow', () => {
    const range = resolveJourneyRange(
      '2026-10-01',
      '2026-10-30',
      new Date('2026-10-30T12:00:00Z'),
    );

    it('counts exits when there is no next page view within 30 minutes', async () => {
      await insert([
        // A: / -> /trends -> (31 min gap) /trends -> end
        [A, 'page_view', '/', '2026-10-10T10:00:00Z'],
        [A, 'page_view', '/trends', '2026-10-10T10:01:00Z'],
        [A, 'page_view', '/trends', '2026-10-10T10:32:00Z'],
        // A's non-page events never count as views.
        [A, 'profile_view', '/users/:address', '2026-10-10T10:02:00Z'],
        // B: / -> /users/:address -> end
        [B, 'page_view', '/', '2026-10-10T11:00:00Z'],
        [B, 'page_view', '/users/:address', '2026-10-10T11:10:00Z'],
        // C: / -> end
        [C, 'page_view', '/', '2026-10-10T12:00:00Z'],
      ]);

      const report = await queries.getPageFlow(range);
      const byPage = Object.fromEntries(report.pages.map((p) => [p.page, p]));
      expect(byPage['/trends']).toMatchObject({
        views: 2,
        visitors: 1,
        exits: 2,
        exitRate: 100,
        nextPages: [],
      });
      expect(byPage['/']).toMatchObject({
        views: 3,
        visitors: 3,
        exits: 1,
        exitRate: 33.3,
      });
      expect(byPage['/'].nextPages).toEqual([
        { page: '/trends', count: 1 },
        { page: '/users/:address', count: 1 },
      ]);
      expect(byPage['/users/:address']).toMatchObject({ views: 1, exits: 1 });
      // Sorted by exits, most first.
      expect(report.pages[0].page).toBe('/trends');
    });

    const TOKEN = '/trends/tokens/:tokenName';
    const E = '55555555-5555-4555-8555-555555555555';
    const tokenVisits = (): [string, string, string, string][] => [
      // Before any page view: tied to no page.
      [A, 'wallet_connected', '/', '2026-10-10T09:59:00Z'],
      // A: token page, engaged, Trade tab twice, bought, then a post (no exit here).
      [A, 'page_view', TOKEN, '2026-10-10T10:00:00Z'],
      [A, 'token_view', TOKEN, '2026-10-10T10:00:00Z'],
      [A, 'page_engaged', TOKEN, '2026-10-10T10:00:10Z'],
      [A, 'token_tab_trade', TOKEN, '2026-10-10T10:00:12Z'],
      [A, 'token_tab_trade', TOKEN, '2026-10-10T10:00:20Z'],
      [A, 'token_buy_done', TOKEN, '2026-10-10T10:00:40Z'],
      [A, 'page_view', '/post/:slug', '2026-10-10T10:01:00Z'],
      // B: engaged, then a link to another site.
      [B, 'page_view', TOKEN, '2026-10-10T11:00:00Z'],
      [B, 'token_view', TOKEN, '2026-10-10T11:00:00Z'],
      [B, 'page_engaged', TOKEN, '2026-10-10T11:00:05Z'],
      [B, 'outbound_click', TOKEN, '2026-10-10T11:00:05Z'],
      // C: opened another app page in a new tab.
      [C, 'page_view', TOKEN, '2026-10-10T12:00:00Z'],
      [C, 'page_engaged', TOKEN, '2026-10-10T12:00:03Z'],
      [C, 'new_tab_open', TOKEN, '2026-10-10T12:00:03Z'],
      // D: engaged, opened the buy form (desktop), tapped Earn AE, left.
      [D, 'page_view', TOKEN, '2026-10-10T13:00:00Z'],
      [D, 'token_view', TOKEN, '2026-10-10T13:00:00Z'],
      [D, 'page_engaged', TOKEN, '2026-10-10T13:00:10Z'],
      [D, 'token_buy_open', TOKEN, '2026-10-10T13:00:12Z'],
      [D, 'earn_ae_card_click', TOKEN, '2026-10-10T13:00:15Z'],
      // E: nothing at all.
      [E, 'page_view', TOKEN, '2026-10-10T14:00:00Z'],
    ];

    it('splits each exit by how it ended and lists what people did on the page', async () => {
      await insert(tokenVisits());
      const report = await queries.getPageFlow(range);
      const byPage = Object.fromEntries(report.pages.map((p) => [p.page, p]));
      expect(byPage[TOKEN]).toMatchObject({
        views: 5,
        visitors: 5,
        exits: 4,
        exitRate: 80,
        exitSplit: {
          bounced: 1,
          engaged: 1,
          external: 1,
          newTab: 1,
        },
        engagedViews: 4,
        nextPages: [{ page: '/post/:slug', count: 1 }],
      });
      // Per view, most views first; page_view/token_view are not actions;
      // the event before any page view belongs to no page.
      expect(byPage[TOKEN].actions).toEqual([
        { event: 'page_engaged', count: 4, views: 4, pctOfViews: 80 },
        { event: 'token_tab_trade', count: 2, views: 1, pctOfViews: 20 },
        { event: 'earn_ae_card_click', count: 1, views: 1, pctOfViews: 20 },
        { event: 'new_tab_open', count: 1, views: 1, pctOfViews: 20 },
        { event: 'outbound_click', count: 1, views: 1, pctOfViews: 20 },
        { event: 'token_buy_done', count: 1, views: 1, pctOfViews: 20 },
        { event: 'token_buy_open', count: 1, views: 1, pctOfViews: 20 },
      ]);
      expect(byPage['/post/:slug']).toMatchObject({
        views: 1,
        exits: 1,
        exitSplit: { bounced: 1, engaged: 0, external: 0, newTab: 0 },
        actions: [],
      });
      expect(byPage['/']).toBeUndefined();
    });

    it('keeps an action on the page it happened on, not the next one', async () => {
      await insert([
        [A, 'page_view', '/', '2026-10-10T10:00:00Z'],
        [A, 'post_open', '/', '2026-10-10T10:00:05Z'],
        [A, 'page_view', '/post/:slug', '2026-10-10T10:00:06Z'],
        [A, 'post_reply_open', '/post/:slug', '2026-10-10T10:00:30Z'],
        // 31 minutes later: a new visit, and the post page above is an exit.
        [A, 'page_view', '/', '2026-10-10T10:31:07Z'],
      ]);
      const report = await queries.getPageFlow(range);
      const byPage = Object.fromEntries(report.pages.map((p) => [p.page, p]));
      expect(byPage['/'].actions.map((a) => a.event)).toEqual(['post_open']);
      expect(byPage['/post/:slug'].actions.map((a) => a.event)).toEqual([
        'post_reply_open',
      ]);
      // No view in range was engaged, so the exit can't be called a bounce.
      expect(byPage['/post/:slug'].exitSplit).toEqual({
        unknown: 1,
        bounced: 0,
        engaged: 0,
        external: 0,
        newTab: 0,
      });
    });

    it('token page funnel: Trade tab or buy form both count as the middle step', async () => {
      await insert(tokenVisits());
      const report = await queries.getFunnel(
        JOURNEY_FUNNELS.find((f) => f.id === 'token-page'),
        range,
      );
      expect(report.steps.map((s) => s.count)).toEqual([3, 2, 1]);
      expect(report.steps[1].events).toEqual([
        'token_tab_trade',
        'token_buy_open',
      ]);
      expect(report.topDropOffs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            from: 'Token page',
            to: 'Opened Trade or Buy',
            lost: 1,
          }),
        ]),
      );
    });

    it('does not call exits bounces before the app recorded engagement', async () => {
      await insert([
        // Old app: no engagement events at all.
        [A, 'page_view', TOKEN, '2026-10-05T10:00:00Z'],
        [B, 'page_view', TOKEN, '2026-10-05T11:00:00Z'],
        // New app from here on.
        [C, 'page_view', TOKEN, '2026-10-10T10:00:00Z'],
        [C, 'page_engaged', TOKEN, '2026-10-10T10:00:10Z'],
        [D, 'page_view', TOKEN, '2026-10-10T11:00:00Z'],
      ]);
      const report = await queries.getPageFlow(range);
      expect(report.pages[0].exitSplit).toEqual({
        unknown: 2,
        bounced: 1,
        engaged: 1,
        external: 0,
        newTab: 0,
      });
    });

    it('leaves every exit unsplit when the range has no engagement at all', async () => {
      await insert([[A, 'page_view', TOKEN, '2026-10-10T10:00:00Z']]);
      const report = await queries.getPageFlow(range);
      expect(report.pages[0].exitSplit).toMatchObject({
        unknown: 1,
        bounced: 0,
      });
    });
  });

  describe('entry paths', () => {
    const range = resolveJourneyRange(
      '2026-10-01',
      '2026-10-30',
      new Date('2026-10-30T12:00:00Z'),
    );

    /** `count` visits through `pages`, each on its own id starting with `tag`. */
    const visits = (tag: string, count: number, ...pages: string[]) =>
      Array.from({ length: count }, (_, k) =>
        pages.map((page, i): [string, string, string, string] => [
          `${tag}-${String(k).padStart(4, '0')}-4000-8000-000000000000`,
          'page_view',
          page,
          `2026-10-12T10:0${i}:00Z`,
        ]),
      ).flat();

    it('splits visits on a 30 minute gap and follows each entry', async () => {
      await insert([
        // A visit 1: / -> /trends -> /trends/tokens/:tokenName
        [A, 'page_view', '/', '2026-10-10T10:00:00Z'],
        [A, 'page_view', '/trends', '2026-10-10T10:01:00Z'],
        [A, 'page_view', '/trends/tokens/:tokenName', '2026-10-10T10:02:00Z'],
        // Not a page view: never part of a path.
        [A, 'token_view', '/trends/tokens/:tokenName', '2026-10-10T10:02:00Z'],
        // A visit 2 after a 2 h gap: /users/:address, ends.
        [A, 'page_view', '/users/:address', '2026-10-10T12:05:00Z'],
        // B: / -> /trends -> ends
        [B, 'page_view', '/', '2026-10-11T09:00:00Z'],
        [B, 'page_view', '/trends', '2026-10-11T09:03:00Z'],
        // C: / only
        [C, 'page_view', '/', '2026-10-11T11:00:00Z'],
        // D: outside the range
        [D, 'page_view', '/', '2026-10-31T01:00:00Z'],
      ]);

      const all = await queries.getPaths(range, 3, null);
      expect(all.visits).toBe(4);
      expect(all.entries).toEqual([
        { page: '/', visits: 3 },
        { page: '/users/:address', visits: 1 },
      ]);
      const node = (id: string) => all.nodes.find((n) => n.id === id);
      expect(node('1:/')).toMatchObject({ visits: 3, ended: 1 });
      expect(node('2:/trends')).toMatchObject({ visits: 2, ended: 1 });
      expect(node('3:/trends/tokens/:tokenName')).toMatchObject({
        visits: 1,
        ended: 1,
      });
      expect(node('1:/users/:address')).toMatchObject({ visits: 1, ended: 1 });
      expect(all.links).toEqual([
        { source: '1:/', target: '2:/trends', visits: 2 },
        {
          source: '2:/trends',
          target: '3:/trends/tokens/:tokenName',
          visits: 1,
        },
      ]);

      // Two steps: A's visit went on past step 2, so it did not end there.
      const short = await queries.getPaths(range, 2, null);
      expect(short.nodes.find((n) => n.id === '2:/trends')).toMatchObject({
        visits: 2,
        ended: 1,
      });

      const fromProfile = await queries.getPaths(range, 3, '/users/:address');
      expect(fromProfile.visits).toBe(1);
      expect(fromProfile.nodes.map((n) => n.id)).toEqual(['1:/users/:address']);
      // The entry list still covers every entry page.
      expect(fromProfile.entries).toHaveLength(2);
      expect(fromProfile).toMatchObject({
        allVisits: 1,
        onePageVisits: 1,
        pctOnePage: 100,
      });

      // One-page visits: C (/ only) and A's /users/:address visit.
      expect(all).toMatchObject({
        skipOnePage: false,
        allVisits: 4,
        onePageVisits: 2,
        pctOnePage: 50,
      });
      const skipped = await queries.getPaths(range, 3, null, true);
      expect(skipped).toMatchObject({
        skipOnePage: true,
        visits: 2,
        allVisits: 4,
        onePageVisits: 2,
      });
      expect(skipped.visits).toBe(skipped.allVisits - skipped.onePageVisits);
      expect(skipped.nodes.find((n) => n.id === '1:/')).toMatchObject({
        visits: 2,
        ended: 0,
      });
      expect(skipped.nodes.some((n) => n.page === '/users/:address')).toBe(
        false,
      );
      // The picker counts only visits that went on, and drops pages with none.
      expect(skipped.entries).toEqual([{ page: '/', visits: 2 }]);

      // Both filters, as the dashboard asks after a click on an entry page.
      // The summary still counts every visit from that entry.
      const fromRoot = await queries.getPaths(range, 3, '/', true);
      expect(fromRoot).toMatchObject({
        visits: 2,
        allVisits: 3,
        onePageVisits: 1,
        pctOnePage: 33.3,
      });
      expect(fromRoot.entries).toEqual([{ page: '/', visits: 2 }]);
      // No visit from /users/:address went on: an empty graph, and the
      // picker leaves the page out.
      const profileOnly = await queries.getPaths(
        range,
        3,
        '/users/:address',
        true,
      );
      expect(profileOnly).toMatchObject({
        visits: 0,
        nodes: [],
        allVisits: 1,
        onePageVisits: 1,
      });
      expect(profileOnly.entries).toEqual([{ page: '/', visits: 2 }]);
    });

    // A reload starts a new journey id, so the same page twice in a row is a
    // move between two pages of one route, such as two posts.
    it('counts two pages of one route in a row as two steps', async () => {
      await insert([
        [A, 'page_view', '/post/:slug', '2026-10-10T10:00:00Z'],
        [A, 'page_view', '/post/:slug', '2026-10-10T10:00:10Z'],
        [B, 'page_view', '/post/:slug', '2026-10-10T11:00:00Z'],
      ]);
      const report = await queries.getPaths(range, 2, null, true);
      expect(report).toMatchObject({
        visits: 1,
        allVisits: 2,
        onePageVisits: 1,
      });
      expect(report.links).toEqual([
        { source: '1:/post/:slug', target: '2:/post/:slug', visits: 1 },
      ]);
    });

    it('starts a new visit only after a gap of more than 30 minutes', async () => {
      await insert([
        [A, 'page_view', '/', '2026-10-10T10:00:00Z'],
        [A, 'page_view', '/trends', '2026-10-10T10:30:00Z'],
        [B, 'page_view', '/', '2026-10-10T10:00:00Z'],
        [B, 'page_view', '/trends', '2026-10-10T10:30:00.001Z'],
      ]);
      const report = await queries.getPaths(range, 2, null);
      expect(report.allVisits).toBe(3);
      expect(report.links).toEqual([
        { source: '1:/', target: '2:/trends', visits: 1 },
      ]);
    });

    it('picks the top pages of a step after the entry filter', async () => {
      // From /x, step 2 is /p1 (7 visits) down to /p7 (1). From /y, /p7 is
      // the most common step 2 page overall.
      const rows = [1, 2, 3, 4, 5, 6, 7].flatMap((i) =>
        visits(`1000000${i}`, 8 - i, '/x', `/p${i}`),
      );
      await insert([...rows, ...visits('20000000', 10, '/y', '/p7')]);
      const report = await queries.getPaths(range, 2, '/x');
      expect(
        report.nodes.filter((n) => n.step === 2).map((n) => [n.page, n.visits]),
      ).toEqual([
        ['/p1', 7],
        ['/p2', 6],
        ['/p3', 5],
        ['/p4', 4],
        ['/p5', 3],
        ['/p6', 2],
        ['Other pages', 1],
      ]);
    });

    it('picks the top entry pages after hiding one-page visits', async () => {
      // /solo is the most common entry, but none of its visits go on.
      const rows = [1, 2, 3, 4, 5, 6, 7].flatMap((i) =>
        visits(`1000000${i}`, 8 - i, `/e${i}`, '/next'),
      );
      await insert([...rows, ...visits('20000000', 10, '/solo')]);
      const report = await queries.getPaths(range, 2, null, true);
      expect(
        report.nodes.filter((n) => n.step === 1).map((n) => [n.page, n.visits]),
      ).toEqual([
        ['/e1', 7],
        ['/e2', 6],
        ['/e3', 5],
        ['/e4', 4],
        ['/e5', 3],
        ['/e6', 2],
        ['Other pages', 1],
      ]);
    });

    it('lists the most visited entry pages up to the limit and counts every visit', async () => {
      // One more entry page than the list holds. /z sorts last by name but has
      // the most visits, so it must lead.
      const rows = Array.from({ length: ENTRY_PAGES_LIMIT }, (_, i) =>
        visits(
          `3${String(i).padStart(7, '0')}`,
          1,
          `/e${String(i).padStart(2, '0')}`,
        ),
      ).flat();
      await insert([...rows, ...visits('40000000', 2, '/z')]);
      const report = await queries.getPaths(range, 2, null);
      expect(report.entries).toHaveLength(ENTRY_PAGES_LIMIT);
      expect(report.entries[0]).toEqual({ page: '/z', visits: 2 });
      expect(report.entries.map((e) => e.page)).not.toContain(
        `/e${ENTRY_PAGES_LIMIT - 1}`,
      );
      expect(report).toMatchObject({
        allVisits: ENTRY_PAGES_LIMIT + 2,
        onePageVisits: ENTRY_PAGES_LIMIT + 2,
      });
    });

    it('groups pages past the top ones per step as Other pages', async () => {
      const rows: [string, string, string, string][] = [];
      const pages = ['/a', '/b', '/c', '/d', '/e', '/f', '/g', '/h'];
      pages.forEach((page, i) => {
        // /a gets 8 visits, /h gets 1.
        for (let n = 0; n < pages.length - i; n++) {
          const id = `${String(i + 1).repeat(8)}-${String(n).padStart(4, '0')}-4000-8000-000000000000`;
          rows.push([id, 'page_view', page, '2026-10-12T10:00:00Z']);
        }
      });
      await insert(rows);
      const report = await queries.getPaths(range, 2, null);
      const step1 = report.nodes.filter((n) => n.step === 1);
      expect(step1).toHaveLength(7);
      expect(step1[6]).toMatchObject({ page: 'Other pages', visits: 3 });
      expect(report.visits).toBe(36);
    });
  });

  describe('retention', () => {
    it('deletes rows older than 180 days and keeps the rest', async () => {
      const old = new Date(Date.now() - 181 * 24 * 3600 * 1000).toISOString();
      const recent = new Date(
        Date.now() - 179 * 24 * 3600 * 1000,
      ).toISOString();
      await insert([
        [A, 'page_view', '/', old],
        [A, 'page_view', '/', recent],
      ]);
      await app.get(JourneyRetentionService).purgeExpired();
      const rows = await ds.query(`SELECT occurred_at FROM journey_events`);
      expect(rows).toHaveLength(1);
    });
  });

  describe('right now', () => {
    const now = new Date('2026-12-15T12:00:30Z');

    it('counts the last hour from stored and buffered rows, with no ids out', async () => {
      await insert([
        [A, 'page_view', '/', '2026-12-15T11:58:10Z'],
        [A, 'token_view', '/trends/tokens/:tokenName', '2026-12-15T11:59:00Z'],
        [B, 'page_view', '/trends', '2026-12-15T11:40:00Z'],
        // Over an hour ago: out of everything.
        [C, 'page_view', '/old', '2026-12-15T10:59:00Z'],
      ]);
      const report = await queries.getLive(
        [
          {
            anon_id: D,
            event: 'page_view',
            page: '/trends',
            occurred_at: new Date('2026-12-15T12:00:20Z'),
          },
        ],
        now,
      );
      // A and D within 5 minutes; B was 20 minutes ago.
      expect(report.activeVisitors).toBe(2);
      expect(report.perMinute).toHaveLength(60);
      expect(report.perMinute[59]).toEqual({
        minute: '2026-12-15T12:00:00.000Z',
        events: 1,
      });
      expect(report.perMinute[58].events).toBe(1);
      expect(report.perMinute[57].events).toBe(1);
      expect(report.eventsInSeries).toBe(4);
      expect(report.topPages).toEqual([
        { page: '/trends', visitors: 2, events: 2 },
        { page: '/', visitors: 1, events: 1 },
        { page: '/trends/tokens/:tokenName', visitors: 1, events: 1 },
      ]);
      expect(report.recent[0]).toEqual({
        event: 'page_view',
        page: '/trends',
        secondsAgo: 10,
      });
      expect(report.recent.map((r) => r.page)).not.toContain('/old');
      const json = JSON.stringify(report);
      for (const id of [A, B, C, D]) expect(json).not.toContain(id);
    });
  });

  describe('what to fix', () => {
    const TOKEN = '/trends/tokens/:tokenName';
    const id = (n: number) =>
      `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

    it('finds the idle token page, compares with the period before, and skips thin pages', async () => {
      const rows: [string, string, string, string][] = [];
      // One engaged view first in each period, so every view after it counts
      // as recorded by an app version that sends clicks.
      rows.push([id(999), 'page_view', '/', '2026-11-01T00:00:00Z']);
      rows.push([id(999), 'page_engaged', '/', '2026-11-01T00:00:05Z']);
      rows.push([id(998), 'page_view', '/', '2026-11-20T00:00:00Z']);
      rows.push([id(998), 'page_engaged', '/', '2026-11-20T00:00:05Z']);
      // Current range: 40 token views, 30 with nothing, 10 that bought.
      for (let i = 0; i < 40; i++) {
        const at = new Date(Date.UTC(2026, 11, 1, 10, i));
        rows.push([id(i), 'page_view', TOKEN, at.toISOString()]);
        rows.push([id(i), 'token_view', TOKEN, at.toISOString()]);
        if (i < 10) {
          rows.push([
            id(i),
            'token_buy_open',
            TOKEN,
            new Date(at.getTime() + 5000).toISOString(),
          ]);
        }
      }
      // Previous range: 40 views, 20 idle.
      for (let i = 0; i < 40; i++) {
        const at = new Date(Date.UTC(2026, 10, 10, 10, i));
        rows.push([id(100 + i), 'page_view', TOKEN, at.toISOString()]);
        if (i < 20) {
          rows.push([
            id(100 + i),
            'token_buy_open',
            TOKEN,
            new Date(at.getTime() + 5000).toISOString(),
          ]);
        }
      }
      // A thin page: 5 views, all idle.
      for (let i = 0; i < 5; i++) {
        rows.push([
          id(200 + i),
          'page_view',
          '/chat',
          new Date(Date.UTC(2026, 11, 2, 10, i)).toISOString(),
        ]);
      }
      await insert(rows);

      const report = await queries.getInsights(
        resolveJourneyRange('2026-11-16', '2026-12-15'),
      );
      expect(report.previous).toEqual({
        start_date: '2026-10-17',
        end_date: '2026-11-15',
      });
      const idle = report.findings.find((f) => f.kind === 'idle');
      expect(idle).toMatchObject({
        page: TOKEN,
        affected: 30,
        base: 40,
        pct: 75,
        action: 'Put Buy above the fold.',
        change: { previousPct: 50, direction: 'up', better: false },
      });
      expect(idle?.sentence).toBe(
        'Token page: 75% of 40 views end without a single click or open.',
      );
      const funnel = report.findings.find(
        (f) => f.kind === 'funnel' && f.subject.startsWith('Token page'),
      );
      // The Token page funnel step (30 of 40 never open Buy) gives the same
      // fix for the same page, so only one of the two is listed.
      expect(funnel).toBeUndefined();
      expect(
        report.findings.filter((f) => f.action === 'Put Buy above the fold.'),
      ).toHaveLength(1);
      expect(report.findings.some((f) => f.page === '/chat')).toBe(false);
      expect(report.findings.map((f) => f.rank)).toEqual(
        report.findings.map((_, i) => i + 1),
      );
    });

    it('counts each view that opens another site, a new tab or both once', async () => {
      const rows: [string, string, string, string][] = [];
      for (let i = 0; i < 40; i++) {
        // 15 views open only another site, 10 both, 5 only a new tab, 10 neither.
        const events = ['page_view', 'page_engaged'];
        if (i < 25) events.push('outbound_click');
        if (i >= 15 && i < 30) events.push('new_tab_open');
        events.forEach((event, second) =>
          rows.push([
            id(i),
            event,
            '/post/:slug',
            new Date(Date.UTC(2026, 11, 1, 10, i, second)).toISOString(),
          ]),
        );
      }
      await insert(rows);

      const { findings } = await queries.getInsights(
        resolveJourneyRange('2026-12-01', '2026-12-15'),
      );
      expect(findings.find((f) => f.kind === 'leak')?.sentence).toBe(
        'Post page: 30 of 40 views (75%) send people out: 25 to another site, 15 to a new tab.',
      );
    });

    it('says not enough data on a thin range', async () => {
      await insert([[A, 'page_view', '/', '2026-12-10T10:00:00Z']]);
      const report = await queries.getInsights(
        resolveJourneyRange('2026-12-01', '2026-12-15'),
      );
      expect(report).toMatchObject({
        findings: [],
        notEnoughData: true,
        minSample: 30,
      });
    });
  });

  describe('dashboard login', () => {
    beforeEach(async () => {
      await ds.getRepository(AffiliationDashboardSession).clear();
      await ds.getRepository(AffiliationDashboardAdmin).clear();
    });

    it.each([
      '/api/analytics/journey/funnel',
      '/api/analytics/journey/pages',
      '/api/analytics/journey/paths',
      '/api/analytics/journey/live',
      '/api/analytics/journey/insights',
      '/api/analytics/journey/preview',
    ])('answers a signed-out fetch to %s with 401', async (path) => {
      await request(server()).get(path).set(FETCH).expect(401);
    });

    it('redirects a signed-out browser from the dashboard page to setup, then to login', async () => {
      const first = await request(server())
        .get('/api/analytics/journey/preview')
        .set(NAVIGATE)
        .expect(302);
      expect(first.headers.location).toBe('/api/bcl-affiliation/auth/setup');

      await auth.setup('operator', 'hunter2!x');
      const second = await request(server())
        .get('/api/analytics/journey/preview')
        .set(NAVIGATE)
        .expect(302);
      expect(second.headers.location).toBe('/api/bcl-affiliation/auth/login');
    });

    it('serves the JSON and renders the page once signed in', async () => {
      const result = await auth.setup('operator', 'hunter2!x');
      expect(result.status).toBe('ok');
      const cookie = `sh_affiliation_session=${(result as { token: string }).token}`;

      const funnel = await request(server())
        .get('/api/analytics/journey/funnel?funnel=trade')
        .set(FETCH)
        .set('Cookie', cookie)
        .expect(200);
      expect(funnel.body.funnel.id).toBe('trade');
      expect(funnel.body.steps).toHaveLength(3);

      await request(server())
        .get('/api/analytics/journey/funnel?funnel=nope')
        .set(FETCH)
        .set('Cookie', cookie)
        .expect(400);

      const pages = await request(server())
        .get(
          '/api/analytics/journey/pages?start_date=2026-10-01&end_date=2026-10-30',
        )
        .set(FETCH)
        .set('Cookie', cookie)
        .expect(200);
      expect(pages.body.range).toEqual({
        start_date: '2026-10-01',
        end_date: '2026-10-30',
      });

      const paths = await request(server())
        .get('/api/analytics/journey/paths?depth=3&entry=/trends')
        .set(FETCH)
        .set('Cookie', cookie)
        .expect(200);
      expect(paths.body).toMatchObject({
        depth: 3,
        entry: '/trends',
        visits: 0,
      });

      await request(server())
        .get('/api/analytics/journey/paths?depth=9')
        .set(FETCH)
        .set('Cookie', cookie)
        .expect(400);

      await request(server())
        .get('/api/analytics/journey/paths?skip_one_page=maybe')
        .set(FETCH)
        .set('Cookie', cookie)
        .expect(400);

      const skipped = await request(server())
        .get('/api/analytics/journey/paths?skip_one_page=true')
        .set(FETCH)
        .set('Cookie', cookie)
        .expect(200);
      expect(skipped.body).toMatchObject({ skipOnePage: true, visits: 0 });

      const live = await request(server())
        .get('/api/analytics/journey/live')
        .set(FETCH)
        .set('Cookie', cookie)
        .expect(200);
      expect(live.body).toMatchObject({ activeVisitors: 0, activeMinutes: 5 });
      expect(live.body.perMinute).toHaveLength(60);

      const insights = await request(server())
        .get('/api/analytics/journey/insights')
        .set(FETCH)
        .set('Cookie', cookie)
        .expect(200);
      // No dates: the last 90 days.
      const days =
        (Date.parse(insights.body.range.end_date) -
          Date.parse(insights.body.range.start_date)) /
          86400000 +
        1;
      expect(days).toBe(90);
      expect(insights.body.notEnoughData).toBe(true);

      await request(server())
        .get('/api/analytics/journey/insights?start_date=nope')
        .set(FETCH)
        .set('Cookie', cookie)
        .expect(400);

      const page = await request(server())
        .get('/api/analytics/journey/preview')
        .set(NAVIGATE)
        .set('Cookie', cookie)
        .expect(200);
      expect(page.text).toContain('Right now');
      expect(page.text).toContain('What to fix');
      expect(page.text).toContain('data-default-days="90"');
      expect(page.text).toMatch(/data-days="90" aria-pressed="true">90 days</);
      expect(page.text).not.toMatch(/data-days="30" aria-pressed="true"/);
      expect(page.text).toContain('Biggest drop-offs');
      expect(page.text).toContain('Journey from entry');
      expect(page.text).toContain('What people did here');
      expect(page.text).toContain('How exits ended');
      expect(page.text).toContain('No journey events in this range.');
      expect(page.text).toContain('href="/api/analytics/journey/preview"');
    });

    it('reports a journey split by the X redirect on two funnels', async () => {
      const result = await auth.setup('operator', 'hunter2!x');
      const cookie = `sh_affiliation_session=${(result as { token: string }).token}`;
      await insert([
        [A, 'profile_view', '/users/:address', '2026-10-10T10:00:00Z'],
        [A, 'profile_edit_open', '/users/:address', '2026-10-10T10:00:10Z'],
        [A, 'claim_account_open', '/users/:address', '2026-10-10T10:01:00Z'],
        [A, 'x_connect_start', '/users/:address', '2026-10-10T10:02:00Z'],
        // The return from X is a new page load, so a new id.
        [B, 'x_connected', '/profile/x/callback', '2026-10-10T10:03:00Z'],
        [B, 'post_created', '/', '2026-10-10T10:05:00Z'],
        [B, 'token_created', '/trends/create', '2026-10-10T10:06:00Z'],
      ]);
      const counts = async (funnel: string) => {
        const { body } = await request(server())
          .get(
            `/api/analytics/journey/funnel?funnel=${funnel}&start_date=2026-10-01&end_date=2026-10-30`,
          )
          .set(FETCH)
          .set('Cookie', cookie)
          .expect(200);
        return body.steps.map((step: { count: number }) => step.count);
      };

      expect(await counts('onboarding')).toEqual([1, 1, 1, 1]);
      expect(await counts('after-x')).toEqual([1, 1, 1]);
    });
  });
});
