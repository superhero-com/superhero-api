import { JOURNEY_LIMITS } from './journey.constants';
import { JourneyEventRow } from './journey-payload';

/**
 * "Right now": the last hour of events. Counts and route patterns only; no
 * journey id leaves this report.
 */
export type LiveReport = {
  /** Server time the report was computed at (ISO). */
  now: string;
  activeMinutes: number;
  /** Distinct journey ids seen in the last `activeMinutes`. A number only. */
  activeVisitors: number;
  seriesMinutes: number;
  eventsInSeries: number;
  /** One entry per minute, oldest first; the last one is the current minute. */
  perMinute: { minute: string; events: number }[];
  pagesMinutes: number;
  topPages: { page: string; visitors: number; events: number }[];
  /** Newest first. */
  recent: { event: string; page: string; secondsAgo: number }[];
};

/**
 * One statement over the stored rows of the last hour plus the rows still
 * waiting in the ingest buffer (passed as arrays), so the card does not lag
 * the flush timer.
 *
 * $1 now, $2 series minutes, $3 active minutes, $4 top-pages minutes,
 * $5 top pages, $6 latest events, $7..$10 buffered ids, events, pages, times.
 */
export const LIVE_SQL = `
  WITH recent AS MATERIALIZED (
    SELECT anon_id, event, page, occurred_at
    FROM journey_events
    WHERE occurred_at >= $1::timestamptz - make_interval(mins => $2::int)
    UNION ALL
    SELECT b.anon_id, b.event, b.page, b.occurred_at
    FROM unnest($7::uuid[], $8::varchar[], $9::varchar[], $10::timestamptz[])
      AS b(anon_id, event, page, occurred_at)
    WHERE b.occurred_at >= $1::timestamptz - make_interval(mins => $2::int)
  ),
  minutes AS (
    SELECT gs AS minute
    FROM generate_series(
      date_trunc('minute', $1::timestamptz) - make_interval(mins => $2::int - 1),
      date_trunc('minute', $1::timestamptz),
      interval '1 minute'
    ) gs
  ),
  per_minute AS (
    SELECT date_trunc('minute', occurred_at) AS minute, COUNT(*)::int AS events
    FROM recent
    GROUP BY 1
  ),
  pages AS (
    SELECT page, COUNT(DISTINCT anon_id)::int AS visitors, COUNT(*)::int AS events
    FROM recent
    WHERE occurred_at >= $1::timestamptz - make_interval(mins => $4::int)
    GROUP BY page
    ORDER BY visitors DESC, events DESC, page
    LIMIT $5::int
  ),
  latest AS (
    SELECT event, page, occurred_at
    FROM recent
    ORDER BY occurred_at DESC
    LIMIT $6::int
  )
  SELECT
    (SELECT COUNT(DISTINCT anon_id)::int FROM recent
      WHERE occurred_at >= $1::timestamptz - make_interval(mins => $3::int)) AS active_visitors,
    (SELECT COALESCE(json_agg(json_build_object('minute', m.minute, 'events', COALESCE(p.events, 0))
        ORDER BY m.minute), '[]'::json)
      FROM minutes m LEFT JOIN per_minute p ON p.minute = m.minute) AS per_minute,
    (SELECT COALESCE(json_agg(json_build_object('page', page, 'visitors', visitors, 'events', events)
        ORDER BY visitors DESC, events DESC, page), '[]'::json)
      FROM pages) AS top_pages,
    (SELECT COALESCE(json_agg(json_build_object(
        'event', event, 'page', page,
        'seconds_ago', GREATEST(0, FLOOR(EXTRACT(EPOCH FROM ($1::timestamptz - occurred_at))))::int
      ) ORDER BY occurred_at DESC), '[]'::json)
      FROM latest) AS recent
`;

/** Bind parameters for LIVE_SQL. */
export function liveParams(now: Date, buffered: JourneyEventRow[]): unknown[] {
  const since = now.getTime() - JOURNEY_LIMITS.LIVE_SERIES_MINUTES * 60 * 1000;
  const rows = buffered.filter((row) => row.occurred_at.getTime() >= since);
  return [
    now,
    JOURNEY_LIMITS.LIVE_SERIES_MINUTES,
    JOURNEY_LIMITS.LIVE_ACTIVE_MINUTES,
    JOURNEY_LIMITS.LIVE_PAGES_MINUTES,
    JOURNEY_LIMITS.LIVE_TOP_PAGES,
    JOURNEY_LIMITS.LIVE_RECENT_EVENTS,
    rows.map((row) => row.anon_id),
    rows.map((row) => row.event),
    rows.map((row) => row.page),
    rows.map((row) => row.occurred_at),
  ];
}

function jsonRows(value: unknown): any[] {
  if (typeof value === 'string') return JSON.parse(value);
  return Array.isArray(value) ? value : [];
}

/** Shape the LIVE_SQL row. Pure; picks named fields only, never an id. */
export function toLiveReport(
  row: Record<string, unknown> | undefined,
  now: Date,
): LiveReport {
  const perMinute = jsonRows(row?.per_minute).map((m) => ({
    minute: new Date(m.minute).toISOString(),
    events: Number(m.events),
  }));
  return {
    now: now.toISOString(),
    activeMinutes: JOURNEY_LIMITS.LIVE_ACTIVE_MINUTES,
    activeVisitors: Number(row?.active_visitors ?? 0),
    seriesMinutes: JOURNEY_LIMITS.LIVE_SERIES_MINUTES,
    eventsInSeries: perMinute.reduce((sum, m) => sum + m.events, 0),
    perMinute,
    pagesMinutes: JOURNEY_LIMITS.LIVE_PAGES_MINUTES,
    topPages: jsonRows(row?.top_pages).map((p) => ({
      page: String(p.page),
      visitors: Number(p.visitors),
      events: Number(p.events),
    })),
    recent: jsonRows(row?.recent).map((e) => ({
      event: String(e.event),
      page: String(e.page),
      secondsAgo: Number(e.seconds_ago),
    })),
  };
}
