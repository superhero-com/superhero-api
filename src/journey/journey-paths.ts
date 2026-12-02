import { BadRequestException } from '@nestjs/common';
import { JOURNEY_LIMITS, JOURNEY_OTHER_PAGE } from './journey.constants';

/**
 * Entry paths: where visits start and which pages they go to next.
 *
 * A visit is the page views of one journey id with no gap over
 * VISIT_GAP_MINUTES (the same rule as the page-flow table). Its first page is
 * the entry; a reload of the same page is folded into one step, so a path is
 * the list of distinct pages in order. Only the first `depth` steps are read.
 */

export const PATH_DEPTH = { MIN: 2, DEFAULT: 4, MAX: 5 } as const;
/** Pages shown per step; the rest are grouped as "Other pages". */
export const PATH_PAGES_PER_STEP = 6;
/** The rest of a step's pages, once grouped. */
export const PATH_OTHER_PAGES = 'Other pages';

const ENTRY_PATTERN = /^\/[A-Za-z0-9/_:\-.()]*$/;

export function resolvePathDepth(value?: string): number {
  if (value === undefined || value === '') return PATH_DEPTH.DEFAULT;
  const depth = Number(value);
  if (
    !Number.isInteger(depth) ||
    depth < PATH_DEPTH.MIN ||
    depth > PATH_DEPTH.MAX
  ) {
    throw new BadRequestException(
      `depth must be a whole number from ${PATH_DEPTH.MIN} to ${PATH_DEPTH.MAX}`,
    );
  }
  return depth;
}

/** Optional entry page filter: a stored route pattern, or nothing. */
export function resolveEntryPage(value?: string): string | null {
  if (value === undefined || value === '') return null;
  if (
    value === JOURNEY_OTHER_PAGE ||
    (value.length <= JOURNEY_LIMITS.MAX_PAGE_LENGTH &&
      ENTRY_PATTERN.test(value))
  ) {
    return value;
  }
  throw new BadRequestException('entry must be a page pattern such as /trends');
}

/**
 * One statement, grouped down to at most (PATH_PAGES_PER_STEP + 1) ^ depth
 * rows however many visits there are.
 *
 * $1 from, $2 to, $3 visit gap minutes, $4 depth, $5 entry page or NULL,
 * $6 pages kept per step, $7 skip one-page visits.
 */
export function buildPathSql(depth: number): string {
  const steps = Array.from({ length: depth }, (_, i) => i + 1);
  const columns = steps
    .map((i) => `MAX(page) FILTER (WHERE pos = ${i}) AS p${i}`)
    .join(',\n      ');
  const grouped = steps.map((i) => `p${i}`).join(', ');
  return `
  WITH pv AS (
    SELECT anon_id, page, occurred_at, id,
      LAG(occurred_at) OVER w AS prev_at
    FROM journey_events
    WHERE event = 'page_view' AND occurred_at >= $1 AND occurred_at < $2
    WINDOW w AS (PARTITION BY anon_id ORDER BY occurred_at, id)
  ),
  visits AS (
    SELECT anon_id, page, occurred_at, id,
      SUM(CASE WHEN prev_at IS NULL
                 OR occurred_at - prev_at > make_interval(mins => $3)
               THEN 1 ELSE 0 END)
        OVER (PARTITION BY anon_id ORDER BY occurred_at, id) AS visit
    FROM pv
  ),
  marked AS (
    SELECT anon_id, visit, page, occurred_at, id,
      LAG(page) OVER (PARTITION BY anon_id, visit ORDER BY occurred_at, id) AS prev_page
    FROM visits
  ),
  ranked AS (
    SELECT anon_id, visit, page,
      ROW_NUMBER() OVER (PARTITION BY anon_id, visit ORDER BY occurred_at, id) AS pos
    FROM marked
    WHERE prev_page IS DISTINCT FROM page
  ),
  entries AS (
    SELECT anon_id, visit FROM ranked
    WHERE pos = 1 AND ($5::text IS NULL OR page = $5::text)
      AND ($7::boolean IS NOT TRUE OR EXISTS (
        SELECT 1 FROM ranked r2
        WHERE r2.anon_id = ranked.anon_id AND r2.visit = ranked.visit
          AND r2.pos = 2
      ))
  ),
  kept AS MATERIALIZED (
    SELECT r.anon_id, r.visit, r.page, r.pos
    FROM ranked r
    JOIN entries e ON e.anon_id = r.anon_id AND e.visit = r.visit
    WHERE r.pos <= $4 + 1
  ),
  top_pages AS (
    SELECT pos, page FROM (
      SELECT pos, page,
        ROW_NUMBER() OVER (PARTITION BY pos ORDER BY COUNT(*) DESC, page) AS rn
      FROM kept WHERE pos <= $4
      GROUP BY pos, page
    ) t WHERE rn <= $6
  ),
  bucketed AS (
    SELECT k.anon_id, k.visit, k.pos,
      CASE WHEN k.pos > $4 THEN k.page
           WHEN t.page IS NOT NULL THEN k.page
           ELSE '${PATH_OTHER_PAGES}' END AS page
    FROM kept k
    LEFT JOIN top_pages t ON t.pos = k.pos AND t.page = k.page
  ),
  paths AS (
    SELECT anon_id, visit,
      ${columns},
      BOOL_OR(pos > $4) AS continued
    FROM bucketed
    GROUP BY anon_id, visit
  )
  SELECT ${grouped}, continued, COUNT(*)::int AS visits
  FROM paths
  GROUP BY ${grouped}, continued
  ORDER BY visits DESC
`;
}

/**
 * Entry page of every visit in range, with how many of those visits opened
 * another page. A visit that only reloads its entry page saw one page.
 * $1 from, $2 to, $3 gap. One row per entry page pattern.
 */
export const ENTRY_PAGES_SQL = `
  WITH pv AS (
    SELECT anon_id, page, occurred_at, id,
      LAG(occurred_at) OVER w AS prev_at
    FROM journey_events
    WHERE event = 'page_view' AND occurred_at >= $1 AND occurred_at < $2
    WINDOW w AS (PARTITION BY anon_id ORDER BY occurred_at, id)
  ),
  visits AS (
    SELECT anon_id, page, occurred_at, id,
      SUM(CASE WHEN prev_at IS NULL
                 OR occurred_at - prev_at > make_interval(mins => $3)
               THEN 1 ELSE 0 END)
        OVER (PARTITION BY anon_id ORDER BY occurred_at, id) AS visit
    FROM pv
  ),
  firsts AS (
    SELECT anon_id, visit, page,
      FIRST_VALUE(page) OVER (
        PARTITION BY anon_id, visit ORDER BY occurred_at, id
      ) AS entry
    FROM visits
  ),
  per_visit AS (
    SELECT entry, BOOL_OR(page <> entry) AS went_on
    FROM firsts
    GROUP BY anon_id, visit, entry
  )
  SELECT entry AS page,
    COUNT(*)::int AS visits,
    (COUNT(*) FILTER (WHERE went_on))::int AS went_on
  FROM per_visit
  GROUP BY entry
  ORDER BY visits DESC, entry
`;

/** Entry pages offered in the filter. */
export const ENTRY_PAGES_LIMIT = 30;

/** `skip_one_page`: hide visits that never left their entry page. */
export function resolveSkipOnePage(value?: string): boolean {
  if (
    value === undefined ||
    value === '' ||
    value === 'false' ||
    value === '0'
  ) {
    return false;
  }
  if (value === 'true' || value === '1') return true;
  throw new BadRequestException('skip_one_page must be true or false');
}

export type EntryPageRow = { page: string; visits: number; wentOn: number };

/** Every visit in range, and the ones that saw only one page. */
export function summarizeEntries(rows: EntryPageRow[]): {
  allVisits: number;
  onePageVisits: number;
  pctOnePage: number;
} {
  const allVisits = rows.reduce((sum, r) => sum + r.visits, 0);
  const onePageVisits = rows.reduce((sum, r) => sum + r.visits - r.wentOn, 0);
  return {
    allVisits,
    onePageVisits,
    pctOnePage: pct(onePageVisits, allVisits),
  };
}

export type PathRow = {
  /** Pages in order, one per step; null after the visit ended. */
  pages: (string | null)[];
  /** The visit went on past the last step shown. */
  continued: boolean;
  visits: number;
};

export type PathNode = {
  id: string;
  step: number;
  page: string;
  visits: number;
  /** Visits that ended on this page (no next page within the visit). */
  ended: number;
  /** Ended as a share of this node's visits, 0-100. */
  pctEnded: number;
};

export type PathLink = { source: string; target: string; visits: number };

export type TopPath = {
  pages: string[];
  /** The visit went on past the last page shown. */
  continued: boolean;
  visits: number;
  pctOfVisits: number;
};

export type PathGraph = {
  depth: number;
  entry: string | null;
  /** Visits that never left their entry page were left out. */
  skipOnePage: boolean;
  visits: number;
  /** Visits still going at each step, and how many ended there. */
  steps: { step: number; visits: number; ended: number }[];
  /** Every entry page in the range with its visits, for the entry filter. */
  entries: { page: string; visits: number }[];
  nodes: PathNode[];
  links: PathLink[];
  topPaths: TopPath[];
};

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function pct(part: number, whole: number): number {
  return whole > 0 ? round1((part / whole) * 100) : 0;
}

export const nodeId = (step: number, page: string) => `${step}:${page}`;

/** Top paths listed under the graph. */
export const TOP_PATHS_LIMIT = 10;

/** Shape grouped path rows into graph nodes and links. Pure, for tests. */
export function buildPathGraph(
  rows: PathRow[],
  depth: number,
  entry: string | null,
  entries: { page: string; visits: number }[] = [],
  skipOnePage = false,
): PathGraph {
  const nodes = new Map<string, PathNode>();
  const links = new Map<string, PathLink>();
  const paths = new Map<string, TopPath>();
  let visits = 0;

  for (const row of rows) {
    const pages = row.pages.slice(0, depth);
    const length = pages.findIndex((p) => p === null);
    const steps = (length === -1 ? pages : pages.slice(0, length)) as string[];
    if (!steps.length || row.visits <= 0) continue;
    visits += row.visits;

    steps.forEach((page, index) => {
      const step = index + 1;
      const id = nodeId(step, page);
      const node =
        nodes.get(id) ??
        ({ id, step, page, visits: 0, ended: 0, pctEnded: 0 } as PathNode);
      node.visits += row.visits;
      const last = index === steps.length - 1;
      // On the last step shown, a visit that went on did not end there.
      if (last && !(step === depth && row.continued)) node.ended += row.visits;
      nodes.set(id, node);
      if (!last) {
        const target = nodeId(step + 1, steps[index + 1]);
        const key = `${id}>${target}`;
        const link = links.get(key) ?? { source: id, target, visits: 0 };
        link.visits += row.visits;
        links.set(key, link);
      }
    });

    const key = `${steps.join('>')}|${row.continued && steps.length === depth ? 1 : 0}`;
    const path =
      paths.get(key) ??
      ({
        pages: steps,
        continued: row.continued && steps.length === depth,
        visits: 0,
        pctOfVisits: 0,
      } as TopPath);
    path.visits += row.visits;
    paths.set(key, path);
  }

  const nodeList = [...nodes.values()]
    .map((node) => ({ ...node, pctEnded: pct(node.ended, node.visits) }))
    .sort(
      (a, b) =>
        a.step - b.step ||
        Number(a.page === PATH_OTHER_PAGES) -
          Number(b.page === PATH_OTHER_PAGES) ||
        b.visits - a.visits ||
        a.page.localeCompare(b.page),
    );

  const steps = Array.from({ length: depth }, (_, i) => {
    const step = i + 1;
    const here = nodeList.filter((n) => n.step === step);
    return {
      step,
      visits: here.reduce((sum, n) => sum + n.visits, 0),
      ended: here.reduce((sum, n) => sum + n.ended, 0),
    };
  });

  return {
    depth,
    entry,
    skipOnePage,
    visits,
    steps,
    entries,
    nodes: nodeList,
    links: [...links.values()].sort((a, b) => b.visits - a.visits),
    topPaths: [...paths.values()]
      .map((p) => ({ ...p, pctOfVisits: pct(p.visits, visits) }))
      .sort((a, b) => b.visits - a.visits || a.pages.length - b.pages.length)
      .slice(0, TOP_PATHS_LIMIT),
  };
}
