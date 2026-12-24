import { JOURNEY_LIMITS, JOURNEY_OTHER_PAGE } from './journey.constants';
import { pct } from './journey-percent';
import type { FunnelStepReport } from './journey-query.service';

/**
 * "What to fix": a few ranked, plain findings built from the funnels and the
 * per-page numbers already collected, each compared with the previous period
 * of the same length. Pure functions only, so the ranking and the thresholds
 * are tested without a database.
 */

export type InsightKind = 'funnel' | 'exits' | 'idle' | 'leak';

/** Per-page numbers for one period (see INSIGHT_PAGES_SQL). */
export type InsightPageRow = {
  page: string;
  views: number;
  exits: number;
  /** Views recorded by an app version that sends engagement and clicks. */
  knownViews: number;
  /** Known views with no click, tap-through or open at all. */
  idleViews: number;
  /** Known views with a link to another site. */
  outboundViews: number;
  /** Known views with an app page opened in a new tab. */
  newTabViews: number;
  /** Known views with either; one that did both counts once. */
  leakViews: number;
  exitSplit: {
    bounced: number;
    engaged: number;
    external: number;
    newTab: number;
    unknown: number;
  };
};

export type InsightFunnel = {
  id: string;
  label: string;
  steps: Pick<
    FunnelStepReport,
    'index' | 'label' | 'event' | 'events' | 'count' | 'lostFromPrevious'
  >[];
};

export type InsightInput = {
  funnels: InsightFunnel[];
  pages: InsightPageRow[];
};

export type InsightChange = {
  /** The same rate in the previous period; null when it had too little data. */
  previousPct: number | null;
  /** Percentage points, now minus before; null with no comparison. */
  deltaPts: number | null;
  direction: 'up' | 'down' | 'flat' | 'none';
  /** True when the change is an improvement (every rate here is a loss). */
  better: boolean | null;
  text: string;
};

export type Insight = {
  rank: number;
  kind: InsightKind;
  /** Route pattern, or null for a funnel step. */
  page: string | null;
  /** Short subject: a page name or "Funnel: from → to". */
  subject: string;
  /** What the finding is about: the page name, or the step people leave. */
  topic: string;
  /** One plain sentence with the numbers. */
  sentence: string;
  /** One concrete thing to try. */
  action: string;
  /** People or views behind the finding; the ranking key. */
  affected: number;
  /** The base the rate is taken from. */
  base: number;
  /** affected / base, 0-100. */
  pct: number;
  change: InsightChange;
};

export type InsightsReport = {
  range: { start_date: string; end_date: string };
  previous: { start_date: string; end_date: string };
  minSample: number;
  findings: Insight[];
  /** True when nothing passed the minimum sample. */
  notEnoughData: boolean;
};

/** Floors on top of the minimum sample, so a finding is worth acting on. */
export const INSIGHT_FLOORS = {
  /** Share of the previous step lost. */
  funnelPctLost: 20,
  /** Exits per view. */
  exitRate: 25,
  /** Views with no action at all. */
  idlePct: 50,
  /** Views that sent people to another site or a new tab. */
  leakPct: 5,
} as const;

/** Findings kept per kind before the overall ranking. */
const PER_KIND: Record<InsightKind, number> = {
  funnel: 2,
  exits: 2,
  idle: 2,
  leak: 1,
};

/** Change below this many points is "about the same". */
const FLAT_PTS = 1;

const nf = new Intl.NumberFormat('en-US');

const PAGE_NAMES: Record<string, string> = {
  '/': 'Home',
  '/trends': 'Trends',
  '/trends/tokens': 'Token list',
  '/trends/tokens/:tokenName': 'Token page',
  '/trending/tokens/:tokenName': 'Token page',
  '/users/:address': 'Profile page',
  '/post/:slug': 'Post page',
  '/trends/create': 'Create token',
  '/trending/create': 'Create token',
  '/defi/swap': 'Swap',
  '/chat': 'Chat',
  [JOURNEY_OTHER_PAGE]: 'Unknown page',
};

/** Friendly page name, with the route pattern when it is not a known page. */
export function pageLabel(page: string): string {
  const name = PAGE_NAMES[page];
  return name ? `${name} (${page})` : page;
}

function shortName(page: string): string {
  return PAGE_NAMES[page] ?? page;
}

const IDLE_ACTIONS: Record<string, string> = {
  'Token page': 'Put Buy above the fold.',
  Home: 'Put one clear first action at the top.',
  'Profile page': 'Show Follow and Tip first.',
  'Post page': 'Put Reply and Tip next to the post.',
  'Token list': 'Make each row open its token in one tap.',
};

const FUNNEL_ACTIONS: Record<string, string> = {
  profile_edit_open: 'Make Edit easier to find on the profile.',
  claim_account_open: 'Say what claiming gives, next to the button.',
  x_connect_start: 'Offer Connect X right after the claim.',
  wallet_connect_open: 'Show Connect wallet where people need it.',
  wallet_connected: 'Test the wallet connect flow on mobile.',
  post_created: 'Prompt a first post right after connecting.',
  token_created: 'Link Create a token from the post success screen.',
  token_buy_open: 'Put Buy above the fold.',
  token_tab_trade: 'Put Buy above the fold.',
  token_buy_done: 'Cut steps between opening Buy and confirming.',
  token_sell_done: 'Show Sell next to the holding after a buy.',
};

function rate(part: number, whole: number): number {
  return pct(part, whole);
}

/** Compare a loss rate with the previous period's. Pure. */
export function compareRate(
  nowPct: number,
  previousPct: number | null,
  periodDays: number,
): InsightChange {
  const period = `the previous ${periodDays} ${periodDays === 1 ? 'day' : 'days'}`;
  if (previousPct === null) {
    return {
      previousPct: null,
      deltaPts: null,
      direction: 'none',
      better: null,
      text: `No comparison: too little data in ${period}.`,
    };
  }
  const delta = Math.round((nowPct - previousPct) * 10) / 10;
  if (Math.abs(delta) < FLAT_PTS) {
    return {
      previousPct,
      deltaPts: delta,
      direction: 'flat',
      better: null,
      text: `About the same as ${period} (${previousPct}%).`,
    };
  }
  const up = delta > 0;
  return {
    previousPct,
    deltaPts: delta,
    direction: up ? 'up' : 'down',
    better: !up,
    text: `${up ? 'Worse' : 'Better'}: ${up ? 'up' : 'down'} ${Math.abs(delta)} points from ${previousPct}% in ${period}.`,
  };
}

type Candidate = Omit<Insight, 'rank' | 'change'> & {
  previousPct: number | null;
};

type FunnelCandidate = {
  key: string;
  /** The start step's events, to spot two funnels starting the same way. */
  from: string;
  /** Sessions that reached the next step. */
  reached: number;
  finding: Candidate;
};

function funnelCandidates(
  input: InsightInput,
  minSample: number,
): FunnelCandidate[] {
  const out: FunnelCandidate[] = [];
  for (const funnel of input.funnels) {
    for (let i = 1; i < funnel.steps.length; i++) {
      const from = funnel.steps[i - 1];
      const to = funnel.steps[i];
      // "Any page" reaches everyone; the next step is a choice, not a leak.
      if (from.events.includes('page_view')) continue;
      if (from.count < minSample) continue;
      const lost = Math.max(from.count - to.count, 0);
      const lostPct = rate(lost, from.count);
      if (lostPct < INSIGHT_FLOORS.funnelPctLost) continue;
      out.push({
        key: `${funnel.id}:${i}`,
        from: [...from.events].sort().join('|'),
        reached: to.count,
        finding: {
          kind: 'funnel',
          page: null,
          subject: `${funnel.label}: ${from.label} → ${to.label}`,
          topic: from.label,
          sentence: `${funnel.label}: ${lostPct}% of ${nf.format(from.count)} sessions stop after "${from.label}" and never reach "${to.label}" (${nf.format(lost)} lost).`,
          action:
            FUNNEL_ACTIONS[to.event] ??
            `Look at what stands between ${from.label} and ${to.label}.`,
          affected: lost,
          base: from.count,
          pct: lostPct,
          previousPct: null,
        },
      });
    }
  }
  // Two funnels can leave the same step (Token page -> Bought, Token page ->
  // Opened Buy). Keep the nearest next step: that is where people stop.
  const nearest = new Map<string, FunnelCandidate>();
  for (const c of out) {
    const kept = nearest.get(c.from);
    if (!kept || c.reached > kept.reached) nearest.set(c.from, c);
  }
  return out.filter((c) => nearest.get(c.from) === c);
}

function previousFunnelPct(
  previous: InsightInput,
  key: string,
  minSample: number,
): number | null {
  const [id, index] = key.split(':');
  const funnel = previous.funnels.find((f) => f.id === id);
  const i = Number(index);
  if (!funnel || !funnel.steps[i]) return null;
  const from = funnel.steps[i - 1].count;
  if (from < minSample) return null;
  return rate(Math.max(from - funnel.steps[i].count, 0), from);
}

function exitAction(split: InsightPageRow['exitSplit']): {
  how: string;
  action: string;
} {
  const known: [keyof typeof split, number][] = [
    ['bounced', split.bounced],
    ['engaged', split.engaged],
    ['external', split.external],
    ['newTab', split.newTab],
  ];
  const total = known.reduce((sum, [, n]) => sum + n, 0);
  if (!total) {
    return {
      how: '',
      action: 'Add a clear next step on this page.',
    };
  }
  const [top, n] = known.sort((a, b) => b[1] - a[1])[0];
  const share = rate(n, total);
  switch (top) {
    case 'bounced':
      return {
        how: ` ${share}% of those left within 10 s without a scroll or tap.`,
        action: 'Make the first screen say what to do next.',
      };
    case 'engaged':
      return {
        how: ` ${share}% of those read or tapped first, then left.`,
        action: 'Add a clear next step where the content ends.',
      };
    case 'external':
      return {
        how: ` ${share}% of those left for another site.`,
        action: 'Check which outside links pull people away.',
      };
    default:
      return {
        how: ` ${share}% of those opened a page in a new tab.`,
        action: 'Mostly new tabs: check the links people open that way.',
      };
  }
}

function pageCandidates(
  rows: InsightPageRow[],
  minSample: number,
): Record<'exits' | 'idle' | 'leak', Candidate[]> {
  const exits: Candidate[] = [];
  const idle: Candidate[] = [];
  const leak: Candidate[] = [];
  for (const row of rows) {
    const name = shortName(row.page);
    if (row.views >= minSample) {
      const exitRate = rate(row.exits, row.views);
      if (exitRate >= INSIGHT_FLOORS.exitRate) {
        const { how, action } = exitAction(row.exitSplit);
        exits.push({
          kind: 'exits',
          page: row.page,
          subject: pageLabel(row.page),
          topic: name,
          sentence: `${name}: ${nf.format(row.exits)} of ${nf.format(row.views)} views (${exitRate}%) end the visit here.${how}`,
          action,
          affected: row.exits,
          base: row.views,
          pct: exitRate,
          previousPct: null,
        });
      }
    }
    if (row.knownViews >= minSample) {
      const idlePct = rate(row.idleViews, row.knownViews);
      if (idlePct >= INSIGHT_FLOORS.idlePct) {
        idle.push({
          kind: 'idle',
          page: row.page,
          subject: pageLabel(row.page),
          topic: name,
          sentence: `${name}: ${idlePct}% of ${nf.format(row.knownViews)} views end without a single click or open.`,
          action: IDLE_ACTIONS[name] ?? 'Give this page one obvious button.',
          affected: row.idleViews,
          base: row.knownViews,
          pct: idlePct,
          previousPct: null,
        });
      }
      const leakPct = rate(row.leakViews, row.knownViews);
      if (leakPct >= INSIGHT_FLOORS.leakPct) {
        leak.push({
          kind: 'leak',
          page: row.page,
          subject: pageLabel(row.page),
          topic: name,
          sentence: `${name}: ${nf.format(row.leakViews)} of ${nf.format(row.knownViews)} views (${leakPct}%) ${
            !row.newTabViews
              ? 'leave for another site.'
              : !row.outboundViews
                ? 'open a page in a new tab.'
                : `send people out: ${nf.format(row.outboundViews)} to another site, ${nf.format(row.newTabViews)} to a new tab.`
          }`,
          action:
            row.outboundViews >= row.newTabViews
              ? 'Keep the action in the app, or open outside links in a new tab.'
              : 'Check which links open in a new tab; make the main one stay.',
          affected: row.leakViews,
          base: row.knownViews,
          pct: leakPct,
          previousPct: null,
        });
      }
    }
  }
  return { exits, idle, leak };
}

function previousPagePct(
  kind: 'exits' | 'idle' | 'leak',
  page: string,
  previous: InsightPageRow[],
  minSample: number,
): number | null {
  const row = previous.find((r) => r.page === page);
  if (!row) return null;
  if (kind === 'exits') {
    return row.views >= minSample ? rate(row.exits, row.views) : null;
  }
  if (row.knownViews < minSample) return null;
  return kind === 'idle'
    ? rate(row.idleViews, row.knownViews)
    : rate(row.leakViews, row.knownViews);
}

const byAffected = (a: Candidate, b: Candidate) =>
  b.affected - a.affected ||
  b.pct - a.pct ||
  (a.page ?? a.subject).localeCompare(b.page ?? b.subject);

/**
 * Rank the findings: candidates from every kind that pass the minimum sample
 * and the floors, at most a few of each kind, the best of each kind always
 * kept, all ordered by how many sessions or views they cover. Pure.
 */
export function buildInsights(
  current: InsightInput,
  previous: InsightInput,
  periodDays: number,
  minSample: number = JOURNEY_LIMITS.INSIGHT_MIN_SAMPLE,
  maxFindings: number = JOURNEY_LIMITS.INSIGHT_MAX_FINDINGS,
): { findings: Insight[]; notEnoughData: boolean } {
  const funnels = funnelCandidates(current, minSample)
    .map(({ key, finding }): Candidate => ({
      ...finding,
      previousPct: previousFunnelPct(previous, key, minSample),
    }))
    .sort(byAffected)
    .slice(0, PER_KIND.funnel);
  const pages = pageCandidates(current.pages, minSample);
  const byKind: Candidate[][] = [
    funnels,
    ...(['exits', 'idle', 'leak'] as const).map((kind) =>
      pages[kind]
        .map((c) => ({
          ...c,
          previousPct: previousPagePct(
            kind,
            c.page as string,
            previous.pages,
            minSample,
          ),
        }))
        .sort(byAffected)
        .slice(0, PER_KIND[kind]),
    ),
  ];
  // The best finding of every kind first, so a smaller kind (outbound
  // leaks) is not crowded out, then the rest by people affected.
  const firsts = byKind.flatMap((list) => list.slice(0, 1));
  const rest = byKind.flatMap((list) => list.slice(1)).sort(byAffected);
  // One finding per page and fix: "Token page, Put Buy above the fold" from
  // the funnel and from the page numbers is the same advice twice.
  const seen = new Set<string>();
  // The one covering more people stays.
  const unique = [...firsts.sort(byAffected), ...rest].filter((c) => {
    const key = `${c.topic}|${c.action}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const findings = unique
    .slice(0, maxFindings)
    .sort(byAffected)
    .map(({ previousPct, ...c }, i): Insight => ({
      ...c,
      rank: i + 1,
      change: compareRate(c.pct, previousPct, periodDays),
    }));
  return { findings, notEnoughData: findings.length === 0 };
}

/**
 * Per-page numbers for the findings, in one statement. Events are tied to the
 * page view they followed (as in the page flow). Views before the first
 * engaged view in range come from app versions that sent no clicks, so they
 * are left out of the idle and leak bases (`known`).
 *
 * $1/$2 range, $3 visit gap minutes, $4 passive events, $5 minimum views,
 * $6 page limit.
 */
export const INSIGHT_PAGES_SQL = `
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
      LEAD(occurred_at) OVER (PARTITION BY anon_id ORDER BY occurred_at, id) AS next_at
    FROM ev
    WHERE event = 'page_view'
  ),
  acts AS (
    SELECT anon_id, seq,
      bool_or(event <> ALL($4::varchar[])) AS acted,
      bool_or(event = 'page_engaged') AS engaged,
      bool_or(event = 'outbound_click') AS external,
      bool_or(event = 'new_tab_open') AS new_tab
    FROM ev
    WHERE seq > 0 AND event <> 'page_view'
    GROUP BY anon_id, seq
  ),
  since AS (
    SELECT MIN(pv.occurred_at) AS t
    FROM pv JOIN acts a ON a.anon_id = pv.anon_id AND a.seq = pv.seq
    WHERE a.engaged
  ),
  flagged AS (
    SELECT pv.page,
      COALESCE(pv.occurred_at >= (SELECT t FROM since), false) AS known,
      NOT (next_at IS NOT NULL AND next_at - pv.occurred_at <= make_interval(mins => $3)) AS exit,
      COALESCE(a.acted, false) AS acted,
      COALESCE(a.engaged, false) AS engaged,
      COALESCE(a.external, false) AS external,
      COALESCE(a.new_tab, false) AS new_tab
    FROM pv
    LEFT JOIN acts a ON a.anon_id = pv.anon_id AND a.seq = pv.seq
  )
  SELECT page,
    COUNT(*)::int AS views,
    COUNT(*) FILTER (WHERE exit)::int AS exits,
    COUNT(*) FILTER (WHERE known)::int AS known_views,
    COUNT(*) FILTER (WHERE known AND NOT acted)::int AS idle_views,
    COUNT(*) FILTER (WHERE known AND external)::int AS outbound_views,
    COUNT(*) FILTER (WHERE known AND new_tab)::int AS new_tab_views,
    COUNT(*) FILTER (WHERE known AND (external OR new_tab))::int AS leak_views,
    COUNT(*) FILTER (WHERE exit AND NOT known)::int AS exits_unknown,
    COUNT(*) FILTER (WHERE exit AND known AND external)::int AS exits_external,
    COUNT(*) FILTER (WHERE exit AND known AND NOT external AND new_tab)::int AS exits_new_tab,
    COUNT(*) FILTER (WHERE exit AND known AND NOT external AND NOT new_tab AND engaged)::int AS exits_engaged,
    COUNT(*) FILTER (WHERE exit AND known AND NOT external AND NOT new_tab AND NOT engaged)::int AS exits_bounced
  FROM flagged
  GROUP BY page
  HAVING COUNT(*) >= $5
  ORDER BY views DESC, page
  LIMIT $6
`;

/** Shape one INSIGHT_PAGES_SQL row. Pure. */
export function toInsightPageRow(row: Record<string, unknown>): InsightPageRow {
  const n = (key: string) => Number(row[key] ?? 0);
  return {
    page: String(row.page),
    views: n('views'),
    exits: n('exits'),
    knownViews: n('known_views'),
    idleViews: n('idle_views'),
    outboundViews: n('outbound_views'),
    newTabViews: n('new_tab_views'),
    leakViews: n('leak_views'),
    exitSplit: {
      bounced: n('exits_bounced'),
      engaged: n('exits_engaged'),
      external: n('exits_external'),
      newTab: n('exits_new_tab'),
      unknown: n('exits_unknown'),
    },
  };
}
