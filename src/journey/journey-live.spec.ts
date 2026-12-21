import { JOURNEY_LIMITS } from './journey.constants';
import { LIVE_SQL, liveParams, toLiveReport } from './journey-live';

const A = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-15T12:00:30Z');

describe('journey live report', () => {
  it('passes only buffered rows from the last hour, as parallel arrays', () => {
    const params = liveParams(NOW, [
      {
        anon_id: A,
        event: 'page_view',
        page: '/',
        occurred_at: new Date('2026-12-15T12:00:00Z'),
      },
      {
        anon_id: A,
        event: 'page_view',
        page: '/old',
        occurred_at: new Date('2026-12-15T10:00:00Z'),
      },
    ]);
    expect(params.slice(0, 6)).toEqual([
      NOW,
      JOURNEY_LIMITS.LIVE_SERIES_MINUTES,
      JOURNEY_LIMITS.LIVE_ACTIVE_MINUTES,
      JOURNEY_LIMITS.LIVE_PAGES_MINUTES,
      JOURNEY_LIMITS.LIVE_TOP_PAGES,
      JOURNEY_LIMITS.LIVE_RECENT_EVENTS,
    ]);
    expect(params[6]).toEqual([A]);
    expect(params[8]).toEqual(['/']);
  });

  it('never selects an id into the output', () => {
    // anon_id is read for the distinct count only.
    const outputs = LIVE_SQL.slice(LIVE_SQL.lastIndexOf('SELECT\n'));
    expect(outputs).not.toMatch(/'anon_id'/);
    expect(outputs).toContain('COUNT(DISTINCT anon_id)');
  });

  it('shapes the row into counts and route patterns only', () => {
    const report = toLiveReport(
      {
        active_visitors: 3,
        per_minute: [
          { minute: '2026-12-15T11:59:00Z', events: 2 },
          { minute: '2026-12-15T12:00:00Z', events: 5 },
        ],
        top_pages: [{ page: '/', visitors: 2, events: 6, anon_id: A }],
        recent: [{ event: 'page_view', page: '/', seconds_ago: 4, anon_id: A }],
      },
      NOW,
    );
    expect(report).toEqual({
      now: NOW.toISOString(),
      activeMinutes: 5,
      activeVisitors: 3,
      seriesMinutes: 60,
      eventsInSeries: 7,
      perMinute: [
        { minute: '2026-12-15T11:59:00.000Z', events: 2 },
        { minute: '2026-12-15T12:00:00.000Z', events: 5 },
      ],
      pagesMinutes: 30,
      topPages: [{ page: '/', visitors: 2, events: 6 }],
      recent: [{ event: 'page_view', page: '/', secondsAgo: 4 }],
    });
    expect(JSON.stringify(report)).not.toContain(A);
  });

  it('returns an empty report for no row', () => {
    expect(toLiveReport(undefined, NOW)).toMatchObject({
      activeVisitors: 0,
      eventsInSeries: 0,
      perMinute: [],
      topPages: [],
      recent: [],
    });
  });
});
