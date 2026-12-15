import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  DEFAULT_JOURNEY_FUNNEL_ID,
  JOURNEY_FUNNELS,
  JOURNEY_LIMITS,
  JourneyFunnel,
  PAGE_VIEW_EVENTS,
  PASSIVE_EVENTS,
  stepEvents,
} from './journey.constants';
import { JourneyRange, previousJourneyRange } from './journey-range';
import {
  buildInsights,
  INSIGHT_PAGES_SQL,
  InsightFunnel,
  InsightInput,
  InsightsReport,
  toInsightPageRow,
} from './journey-insights';
import { LIVE_SQL, LiveReport, liveParams, toLiveReport } from './journey-live';
import { JourneyEventRow } from './journey-payload';
import {
  buildPathGraph,
  buildPathSql,
  ENTRY_PAGES_LIMIT,
  PATH_PAGES_PER_STEP,
  PathReport,
  PathRow,
} from './journey-paths';
import { pct } from './journey-percent';

export type FunnelStepReport = {
  index: number;
  label: string;
  event: string;
  /** Every event that completes the step (more than one for an either-or step). */
  events: string[];
  count: number;
  /** Share of the people who did step 1, 0-100. */
  pctOfStart: number;
  /** Share of the previous step that made it here, 0-100 (null for step 1). */
  pctKeptFromPrevious: number | null;
  /** People who did the previous step but never this one (0 for step 1). */
  lostFromPrevious: number;
  /** Same as a share of the previous step, 0-100 (null for step 1). */
  pctLostFromPrevious: number | null;
  /** Median seconds between the previous step and this one (null if none). */
  medianSecondsFromPrevious: number | null;
};

export type FunnelDropOff = {
  fromIndex: number;
  toIndex: number;
  from: string;
  to: string;
  lost: number;
  pctLost: number;
};

export type FunnelReport = {
  funnel: { id: string; label: string };
  funnels: { id: string; label: string; steps: string[] }[];
  range: { start_date: string; end_date: string };
  /** Every journey event in the range; 0 drives the dashboard empty state. */
  eventsInRange: number;
  steps: FunnelStepReport[];
  /** Transitions ordered by people lost, worst first. */
  topDropOffs: FunnelDropOff[];
};

/** How the exits of a page ended. The five counts add up to `exits`. */
export type ExitSplit = {
  /** From app versions that did not record engagement yet: can't be split. */
  unknown: number;
  /** Nothing seen after the page view: no 10 s on the page, no scroll, no tap. */
  bounced: number;
  /** Engaged (time, scroll or a tap), then left without another page view. */
  engaged: number;
  /** Clicked a link to another site (explorer, X, a wallet app...). */
  external: number;
  /** Opened a page of the app in a new tab, which starts its own visit. */
  newTab: number;
};

export type PageAction = {
  event: string;
  /** Times it happened. */
  count: number;
  /** Page views where it happened at least once. */
  views: number;
  /** views / page views, 0-100. */
  pctOfViews: number;
};

export type PageFlowRow = {
  page: string;
  views: number;
  visitors: number;
  exits: number;
  /** exits / views, 0-100. */
  exitRate: number;
  exitSplit: ExitSplit;
  /** Page views with page_engaged. */
  engagedViews: number;
  nextPages: { page: string; count: number }[];
  /** What people did on this page, most page views first. */
  actions: PageAction[];
};

export type PageFlowReport = {
  range: { start_date: string; end_date: string };
  visitGapMinutes: number;
  pages: PageFlowRow[];
};

/** Pages returned by the page-flow query, worst exits first. */
export const PAGE_FLOW_LIMIT = 50;

function jsonRows(value: unknown): any[] {
  if (typeof value === 'string') return JSON.parse(value);
  return Array.isArray(value) ? value : [];
}

export function findJourneyFunnel(id?: string): JourneyFunnel | null {
  return (
    JOURNEY_FUNNELS.find(
      (funnel) => funnel.id === (id || DEFAULT_JOURNEY_FUNNEL_ID),
    ) ?? null
  );
}

export function listJourneyFunnels(): FunnelReport['funnels'] {
  return JOURNEY_FUNNELS.map((funnel) => ({
    id: funnel.id,
    label: funnel.label,
    steps: funnel.steps.map((step) => step.label),
  }));
}

/**
 * Shape per-step counts into the dashboard report. Pure, so the arithmetic is
 * tested without a database.
 */
export function buildFunnelSteps(
  funnel: JourneyFunnel,
  counts: number[],
  medians: (number | null)[],
): { steps: FunnelStepReport[]; topDropOffs: FunnelDropOff[] } {
  const start = counts[0] ?? 0;
  const steps = funnel.steps.map((step, index): FunnelStepReport => {
    const count = counts[index] ?? 0;
    if (index === 0) {
      return {
        index,
        label: step.label,
        event: step.event,
        events: stepEvents(step),
        count,
        pctOfStart: start > 0 ? 100 : 0,
        pctKeptFromPrevious: null,
        lostFromPrevious: 0,
        pctLostFromPrevious: null,
        medianSecondsFromPrevious: null,
      };
    }
    const previous = counts[index - 1] ?? 0;
    const lost = Math.max(previous - count, 0);
    const median = medians[index];
    return {
      index,
      label: step.label,
      event: step.event,
      events: stepEvents(step),
      count,
      pctOfStart: pct(count, start),
      pctKeptFromPrevious: previous > 0 ? pct(count, previous) : null,
      lostFromPrevious: lost,
      pctLostFromPrevious: previous > 0 ? pct(lost, previous) : null,
      medianSecondsFromPrevious:
        median === null || median === undefined ? null : Math.round(median),
    };
  });

  const topDropOffs = steps
    .slice(1)
    .filter((step) => step.lostFromPrevious > 0)
    .map((step): FunnelDropOff => ({
      fromIndex: step.index - 1,
      toIndex: step.index,
      from: steps[step.index - 1].label,
      to: step.label,
      lost: step.lostFromPrevious,
      pctLost: step.pctLostFromPrevious ?? 0,
    }))
    .sort(
      (a, b) =>
        b.lost - a.lost || b.pctLost - a.pctLost || a.toIndex - b.toIndex,
    );

  return { steps, topDropOffs };
}

/**
 * Sequential funnel in one statement.
 *
 * `s1` is each id's FIRST occurrence of step 1 in the range; every later
 * `sN` is that id's first occurrence of step N at or after its matched step
 * N-1. At or after, because a wallet deep-link return records page_view and
 * wallet_connected in the same millisecond. Taking the earliest match at each
 * step is what maximises how far an id gets, so this is exact, not a sample:
 * there is no row cap, and the work is bounded by the (event, occurred_at) and
 * (anon_id, occurred_at) indexes and the 180-day range limit. Later steps
 * repeat `>= $1` although `>= p.t` implies it, so an index scan on
 * (event, occurred_at) starts at the range instead of reading all retained
 * rows of that event.
 */
export function buildFunnelSql(stepCount: number): string {
  const ctes: string[] = [
    `s1 AS (
      SELECT anon_id, MIN(occurred_at) AS t
      FROM journey_events
      WHERE event = ANY($3::varchar[]) AND occurred_at >= $1 AND occurred_at < $2
      GROUP BY anon_id
    )`,
  ];
  for (let i = 2; i <= stepCount; i++) {
    ctes.push(`s${i} AS (
      SELECT p.anon_id, MIN(e.occurred_at) AS t
      FROM s${i - 1} p
      JOIN journey_events e
        ON e.anon_id = p.anon_id
       AND e.event = ANY($${i + 2}::varchar[])
       AND e.occurred_at >= p.t
       AND e.occurred_at >= $1
       AND e.occurred_at < $2
      GROUP BY p.anon_id
    )`);
  }
  const selects: string[] = [
    `SELECT 1 AS step, COUNT(*)::int AS count, NULL::float8 AS median_seconds FROM s1`,
  ];
  for (let i = 2; i <= stepCount; i++) {
    selects.push(`SELECT ${i} AS step, COUNT(*)::int AS count,
      percentile_cont(0.5) WITHIN GROUP (
        ORDER BY EXTRACT(EPOCH FROM (c.t - p.t))
      )::float8 AS median_seconds
      FROM s${i} c JOIN s${i - 1} p ON p.anon_id = c.anon_id`);
  }
  return `WITH ${ctes.join(',\n')}\n${selects.join('\nUNION ALL\n')}\nORDER BY step`;
}

/**
 * Page flow. Every event in range is tied to the page view it followed: per
 * id, ordered by time, `seq` counts the page views so far, so an event with
 * seq N happened on page view N (before the next one). A page view whose next
 * page view comes more than 30 minutes later (or never, or after the range)
 * ended the visit and counts as an exit. Each exit is then split by what
 * happened on that view, first match wins: a link to another site, a page of
 * the app opened in a new tab, engaged, or nothing at all (a bounce). Views
 * before the first engaged view in range come from app versions that did not
 * record engagement, so their exits are `unknown` rather than bounces. Per page
 * also: the top 3 next pages and the actions taken there, counted per view.
 *
 * $1/$2 range, $3 visit gap minutes, $4 page limit, $5 events left out of
 * the actions (sent with every view), $6 actions per page.
 */
export const PAGE_FLOW_SQL = `
  WITH ev AS MATERIALIZED (
    SELECT id, anon_id, event, page, occurred_at,
      COUNT(*) FILTER (WHERE event = 'page_view') OVER (
        PARTITION BY anon_id ORDER BY occurred_at, id
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) AS seq
    FROM journey_events
    WHERE occurred_at >= $1 AND occurred_at < $2
  ),
  pv AS (
    SELECT anon_id, seq, page, occurred_at,
      LEAD(page) OVER w AS next_page,
      LEAD(occurred_at) OVER w AS next_at
    FROM ev
    WHERE event = 'page_view'
    WINDOW w AS (PARTITION BY anon_id ORDER BY occurred_at, id)
  ),
  acts AS (
    SELECT anon_id, seq,
      bool_or(event = 'page_engaged') AS engaged,
      bool_or(event = 'outbound_click') AS external,
      bool_or(event = 'new_tab_open') AS new_tab
    FROM ev
    WHERE seq > 0 AND event IN ('page_engaged', 'outbound_click', 'new_tab_open')
    GROUP BY anon_id, seq
  ),
  -- Engagement is only recorded from the app release that sends it. Exits
  -- of views before the first page_engaged in range can't be split.
  since AS (
    SELECT MIN(pv.occurred_at) AS t
    FROM pv JOIN acts a ON a.anon_id = pv.anon_id AND a.seq = pv.seq
    WHERE a.engaged
  ),
  flagged AS MATERIALIZED (
    SELECT pv.anon_id, pv.seq, pv.page,
      COALESCE(pv.occurred_at >= (SELECT t FROM since), false) AS known,
      CASE WHEN next_at IS NOT NULL AND next_at - occurred_at <= make_interval(mins => $3)
        THEN next_page END AS next_in_visit,
      COALESCE(a.engaged, false) AS engaged,
      COALESCE(a.external, false) AS external,
      COALESCE(a.new_tab, false) AS new_tab
    FROM pv
    LEFT JOIN acts a ON a.anon_id = pv.anon_id AND a.seq = pv.seq
  ),
  per_page AS (
    SELECT page,
      COUNT(*)::int AS views,
      COUNT(DISTINCT anon_id)::int AS visitors,
      COUNT(*) FILTER (WHERE next_in_visit IS NULL)::int AS exits,
      COUNT(*) FILTER (WHERE next_in_visit IS NULL AND NOT known)::int AS exits_unknown,
      COUNT(*) FILTER (WHERE next_in_visit IS NULL AND known AND external)::int AS exits_external,
      COUNT(*) FILTER (WHERE next_in_visit IS NULL AND known AND NOT external AND new_tab)::int AS exits_new_tab,
      COUNT(*) FILTER (WHERE next_in_visit IS NULL AND known AND NOT external AND NOT new_tab AND engaged)::int AS exits_engaged,
      COUNT(*) FILTER (WHERE next_in_visit IS NULL AND known AND NOT external AND NOT new_tab AND NOT engaged)::int AS exits_bounced,
      COUNT(*) FILTER (WHERE engaged)::int AS engaged_views
    FROM flagged
    GROUP BY page
    ORDER BY exits DESC, views DESC, page
    LIMIT $4
  ),
  next_ranked AS MATERIALIZED (
    SELECT page, next_in_visit AS next_page, COUNT(*)::int AS count,
      ROW_NUMBER() OVER (PARTITION BY page ORDER BY COUNT(*) DESC, next_in_visit) AS rn
    FROM flagged
    WHERE next_in_visit IS NOT NULL AND page IN (SELECT page FROM per_page)
    GROUP BY page, next_in_visit
  ),
  action_ranked AS MATERIALIZED (
    SELECT f.page, e.event, COUNT(*)::int AS count,
      COUNT(DISTINCT (e.anon_id, e.seq))::int AS views,
      ROW_NUMBER() OVER (
        PARTITION BY f.page ORDER BY COUNT(DISTINCT (e.anon_id, e.seq)) DESC, COUNT(*) DESC, e.event
      ) AS rn
    FROM ev e
    JOIN flagged f ON f.anon_id = e.anon_id AND f.seq = e.seq
    WHERE e.seq > 0 AND e.event <> ALL($5::varchar[])
      AND f.page IN (SELECT page FROM per_page)
    GROUP BY f.page, e.event
  )
  SELECT p.*,
    COALESCE(
      (SELECT json_agg(json_build_object('page', n.next_page, 'count', n.count) ORDER BY n.rn)
       FROM next_ranked n WHERE n.page = p.page AND n.rn <= 3),
      '[]'::json
    ) AS next_pages,
    COALESCE(
      (SELECT json_agg(json_build_object('event', a.event, 'count', a.count, 'views', a.views) ORDER BY a.rn)
       FROM action_ranked a WHERE a.page = p.page AND a.rn <= $6),
      '[]'::json
    ) AS actions
  FROM per_page p
  ORDER BY p.exits DESC, p.views DESC, p.page
`;

/** Shape one page-flow row. Pure, so the arithmetic is tested without a database. */
export function toPageFlowRow(row: Record<string, any>): PageFlowRow {
  const views = Number(row.views);
  const exits = Number(row.exits);
  return {
    page: row.page,
    views,
    visitors: Number(row.visitors),
    exits,
    exitRate: pct(exits, views),
    exitSplit: {
      unknown: Number(row.exits_unknown ?? 0),
      bounced: Number(row.exits_bounced ?? 0),
      engaged: Number(row.exits_engaged ?? 0),
      external: Number(row.exits_external ?? 0),
      newTab: Number(row.exits_new_tab ?? 0),
    },
    engagedViews: Number(row.engaged_views ?? 0),
    nextPages: jsonRows(row.next_pages).map(
      (n: { page: string; count: number }) => ({
        page: n.page,
        count: Number(n.count),
      }),
    ),
    actions: jsonRows(row.actions).map(
      (a: { event: string; count: number; views: number }) => ({
        event: a.event,
        count: Number(a.count),
        views: Number(a.views),
        pctOfViews: pct(Number(a.views), views),
      }),
    ),
  };
}

@Injectable()
export class JourneyQueryService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async countEvents(range: JourneyRange): Promise<number> {
    const rows = await this.dataSource.query(
      `SELECT COUNT(*)::int AS count FROM journey_events WHERE occurred_at >= $1 AND occurred_at < $2`,
      [range.from, range.to],
    );
    return Number(rows?.[0]?.count ?? 0);
  }

  private async funnelCounts(
    funnel: JourneyFunnel,
    range: JourneyRange,
  ): Promise<{ counts: number[]; medians: (number | null)[] }> {
    const rows = await this.dataSource.query(
      buildFunnelSql(funnel.steps.length),
      [range.from, range.to, ...funnel.steps.map((step) => stepEvents(step))],
    );
    const counts = funnel.steps.map(() => 0);
    const medians: (number | null)[] = funnel.steps.map(() => null);
    for (const row of rows as {
      step: number;
      count: number;
      median_seconds: number | null;
    }[]) {
      const index = Number(row.step) - 1;
      counts[index] = Number(row.count);
      medians[index] =
        row.median_seconds === null || row.median_seconds === undefined
          ? null
          : Number(row.median_seconds);
    }
    return { counts, medians };
  }

  async getFunnel(
    funnel: JourneyFunnel,
    range: JourneyRange,
  ): Promise<FunnelReport> {
    const [{ counts, medians }, eventsInRange] = await Promise.all([
      this.funnelCounts(funnel, range),
      this.countEvents(range),
    ]);
    const { steps, topDropOffs } = buildFunnelSteps(funnel, counts, medians);
    return {
      funnel: { id: funnel.id, label: funnel.label },
      funnels: listJourneyFunnels(),
      range: { start_date: range.start_date, end_date: range.end_date },
      eventsInRange,
      steps,
      topDropOffs,
    };
  }

  async getPaths(
    range: JourneyRange,
    depth: number,
    entry: string | null,
    skipOnePage = false,
  ): Promise<PathReport> {
    const [row] = await this.dataSource.query(buildPathSql(depth), [
      range.from,
      range.to,
      JOURNEY_LIMITS.VISIT_GAP_MINUTES,
      depth,
      entry,
      PATH_PAGES_PER_STEP,
      skipOnePage,
      ENTRY_PAGES_LIMIT,
    ]);
    const pathRows: PathRow[] = jsonRows(row?.paths).map((path) => ({
      pages: Array.from({ length: depth }, (_, i) => path[`p${i + 1}`] ?? null),
      continued: path.continued === true,
      visits: Number(path.visits),
    }));
    const allVisits = Number(row?.all_visits ?? 0);
    const onePageVisits = Number(row?.one_page_visits ?? 0);
    return {
      range: { start_date: range.start_date, end_date: range.end_date },
      entry,
      skipOnePage,
      entries: jsonRows(row?.entries).map((e) => ({
        page: e.page,
        visits: Number(e.visits),
      })),
      allVisits,
      onePageVisits,
      pctOnePage: pct(onePageVisits, allVisits),
      ...buildPathGraph(pathRows, depth),
    };
  }

  async getPageFlow(range: JourneyRange): Promise<PageFlowReport> {
    const rows = await this.dataSource.query(PAGE_FLOW_SQL, [
      range.from,
      range.to,
      JOURNEY_LIMITS.VISIT_GAP_MINUTES,
      PAGE_FLOW_LIMIT,
      PAGE_VIEW_EVENTS,
      JOURNEY_LIMITS.ACTIONS_PER_PAGE,
    ]);
    return {
      range: { start_date: range.start_date, end_date: range.end_date },
      visitGapMinutes: JOURNEY_LIMITS.VISIT_GAP_MINUTES,
      pages: (rows as any[]).map((row) => toPageFlowRow(row)),
    };
  }

  /**
   * "Right now": the last hour, stored rows plus the rows still waiting in the
   * ingest buffer. Counts and route patterns only.
   */
  async getLive(
    buffered: JourneyEventRow[],
    now: Date = new Date(),
  ): Promise<LiveReport> {
    const [row] = await this.dataSource.query(
      LIVE_SQL,
      liveParams(now, buffered),
    );
    return toLiveReport(row, now);
  }

  private async insightInput(range: JourneyRange): Promise<InsightInput> {
    // One funnel at a time: up to 180 days each, no need to hold six
    // connections for one dashboard card.
    const funnels: InsightFunnel[] = [];
    for (const funnel of JOURNEY_FUNNELS) {
      const { counts, medians } = await this.funnelCounts(funnel, range);
      funnels.push({
        id: funnel.id,
        label: funnel.label,
        steps: buildFunnelSteps(funnel, counts, medians).steps,
      });
    }
    const rows = await this.dataSource.query(INSIGHT_PAGES_SQL, [
      range.from,
      range.to,
      JOURNEY_LIMITS.VISIT_GAP_MINUTES,
      PASSIVE_EVENTS,
      JOURNEY_LIMITS.INSIGHT_MIN_SAMPLE,
      PAGE_FLOW_LIMIT,
    ]);
    return { funnels, pages: (rows as any[]).map((r) => toInsightPageRow(r)) };
  }

  /** "What to fix": ranked findings, each against the previous period. */
  async getInsights(range: JourneyRange): Promise<InsightsReport> {
    const previous = previousJourneyRange(range);
    const current = await this.insightInput(range);
    const before = await this.insightInput(previous);
    const days = Math.round(
      (range.to.getTime() - range.from.getTime()) / 86400000,
    );
    return {
      range: { start_date: range.start_date, end_date: range.end_date },
      previous: {
        start_date: previous.start_date,
        end_date: previous.end_date,
      },
      minSample: JOURNEY_LIMITS.INSIGHT_MIN_SAMPLE,
      ...buildInsights(current, before, days),
    };
  }
}
