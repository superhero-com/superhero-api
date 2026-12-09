import { BadRequestException } from '@nestjs/common';
import { JOURNEY_LIMITS, JOURNEY_OTHER_PAGE } from './journey.constants';
import { PAGE_PATTERN } from './journey-payload';
import { pct } from './journey-percent';

/**
 * Entry paths: where visits start and which pages they go to next.
 *
 * A visit is the page views of one journey id with no gap over
 * VISIT_GAP_MINUTES (the same rule as the page-flow table). Its first page is
 * the entry and every page view is a step, so reading two posts is two steps.
 * Only the first `depth` steps are read.
 */

export const PATH_DEPTH = { MIN: 2, DEFAULT: 4, MAX: 5 } as const;
/** Pages shown per step; the rest are grouped as "Other pages". */
export const PATH_PAGES_PER_STEP = 6;
/** The rest of a step's pages, once grouped. */
export const PATH_OTHER_PAGES = 'Other pages';
/** Entry pages offered in the filter. */
export const ENTRY_PAGES_LIMIT = 30;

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
    (value.length <= JOURNEY_LIMITS.MAX_PAGE_LENGTH && PAGE_PATTERN.test(value))
  ) {
    return value;
  }
  throw new BadRequestException('entry must be a page pattern such as /trends');
}

/** `skip_one_page`: hide visits that opened only one page. */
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

/**
 * One statement for the graph and the entry list, so the range's page views
 * are sorted once. Path rows are grouped down to at most
 * (PATH_PAGES_PER_STEP + 1) ^ depth, and the entry list is cut to $8 rows,
 * however many visits or distinct pages there are: clients choose the pages.
 *
 * $1 from, $2 to, $3 visit gap minutes, $4 depth, $5 entry page or NULL,
 * $6 pages kept per step, $7 skip one-page visits, $8 entry pages listed.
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
  -- Step count and entry come from window functions: an EXISTS lookup into
  -- this CTE planned as a nested loop over every pair of visits.
  ranked AS MATERIALIZED (
    SELECT anon_id, visit, page, pos, steps, entry FROM (
      SELECT anon_id, visit, page,
        ROW_NUMBER() OVER v AS pos,
        COUNT(*) OVER (PARTITION BY anon_id, visit) AS steps,
        FIRST_VALUE(page) OVER v AS entry
      FROM visits
      WINDOW v AS (PARTITION BY anon_id, visit ORDER BY occurred_at, id)
    ) r
    WHERE pos <= $4 + 1
  ),
  entry_pages AS (
    SELECT entry AS page,
      COUNT(*)::int AS visits,
      (COUNT(*) FILTER (WHERE steps > 1))::int AS went_on
    FROM ranked
    WHERE pos = 1
    GROUP BY entry
  ),
  kept AS MATERIALIZED (
    SELECT anon_id, visit, page, pos FROM ranked
    WHERE ($5::text IS NULL OR entry = $5::text)
      AND ($7::boolean IS NOT TRUE OR steps > 1)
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
  ),
  path_rows AS (
    SELECT ${grouped}, continued, COUNT(*)::int AS visits
    FROM paths
    GROUP BY ${grouped}, continued
  )
  SELECT
    (SELECT COALESCE(json_agg(path_rows ORDER BY visits DESC), '[]'::json)
     FROM path_rows) AS paths,
    (SELECT COALESCE(json_agg(e ORDER BY visits DESC, page), '[]'::json)
     FROM (
       SELECT page, visits FROM (
         SELECT page, CASE WHEN $7::boolean THEN went_on ELSE visits END AS visits
         FROM entry_pages
       ) c
       WHERE visits > 0
       ORDER BY visits DESC, page
       LIMIT $8
     ) e) AS entries,
    t.all_visits,
    t.one_page_visits
  FROM (
    SELECT COALESCE(SUM(visits), 0)::int AS all_visits,
      COALESCE(SUM(visits - went_on), 0)::int AS one_page_visits
    FROM entry_pages
    WHERE $5::text IS NULL OR page = $5::text
  ) t
`;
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
  visits: number;
  /** Visits still going at each step, and how many ended there. */
  steps: { step: number; visits: number; ended: number }[];
  nodes: PathNode[];
  links: PathLink[];
  topPaths: TopPath[];
};

export type PathReport = PathGraph & {
  range: { start_date: string; end_date: string };
  entry: string | null;
  /** Visits that opened only one page were left out. */
  skipOnePage: boolean;
  /**
   * The most common entry pages, for the entry filter. With one-page visits
   * hidden, only the visits that went on are counted.
   */
  entries: { page: string; visits: number }[];
  /** Every visit in range from the chosen entry, and the one-page ones. */
  allVisits: number;
  onePageVisits: number;
  pctOnePage: number;
};

export const nodeId = (step: number, page: string) => `${step}:${page}`;

/** Top paths listed under the graph. */
export const TOP_PATHS_LIMIT = 10;

/** Shape grouped path rows into graph nodes and links. Pure, for tests. */
export function buildPathGraph(rows: PathRow[], depth: number): PathGraph {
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
    visits,
    steps,
    nodes: nodeList,
    links: [...links.values()].sort((a, b) => b.visits - a.visits),
    topPaths: [...paths.entries()]
      .sort(
        ([keyA, a], [keyB, b]) =>
          b.visits - a.visits ||
          a.pages.length - b.pages.length ||
          keyA.localeCompare(keyB),
      )
      .slice(0, TOP_PATHS_LIMIT)
      .map(([, p]) => ({ ...p, pctOfVisits: pct(p.visits, visits) })),
  };
}
