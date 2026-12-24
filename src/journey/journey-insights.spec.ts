import {
  buildInsights,
  compareRate,
  INSIGHT_FLOORS,
  InsightFunnel,
  InsightInput,
  InsightPageRow,
  INSIGHT_PAGES_SQL,
  pageLabel,
  toInsightPageRow,
} from './journey-insights';
import { JOURNEY_LIMITS } from './journey.constants';
import { previousJourneyRange, resolveJourneyRange } from './journey-range';

const TOKEN = '/trends/tokens/:tokenName';

function page(
  pageName: string,
  partial: Partial<InsightPageRow> = {},
): InsightPageRow {
  return {
    page: pageName,
    views: 0,
    exits: 0,
    knownViews: 0,
    idleViews: 0,
    outboundViews: 0,
    newTabViews: 0,
    leakViews: 0,
    exitSplit: { bounced: 0, engaged: 0, external: 0, newTab: 0, unknown: 0 },
    ...partial,
  };
}

function funnel(id: string, counts: number[], firstEvent = 'token_view') {
  const events = [firstEvent, 'token_buy_open', 'token_buy_done'];
  return {
    id,
    label: `Funnel ${id}`,
    steps: counts.map((count, index) => ({
      index,
      label: `Step ${index + 1}`,
      event: events[index] ?? 'token_buy_done',
      events: [events[index] ?? 'token_buy_done'],
      count,
      lostFromPrevious: index ? Math.max(counts[index - 1] - count, 0) : 0,
    })),
  } as InsightFunnel;
}

const none: InsightInput = { funnels: [], pages: [] };

describe('buildInsights', () => {
  it('says there is not enough data when every page and step is under the minimum sample', () => {
    const input: InsightInput = {
      funnels: [funnel('trade', [29, 1, 0])],
      pages: [
        page(TOKEN, {
          views: 29,
          exits: 29,
          knownViews: 29,
          idleViews: 29,
          outboundViews: 20,
          leakViews: 20,
        }),
      ],
    };
    const result = buildInsights(input, none, 90);
    expect(result).toEqual({ findings: [], notEnoughData: true });
  });

  it('counts a page once it reaches the minimum sample of 30', () => {
    const input: InsightInput = {
      funnels: [],
      pages: [page(TOKEN, { views: 30, knownViews: 30, idleViews: 20 })],
    };
    const { findings } = buildInsights(input, none, 90);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      kind: 'idle',
      page: TOKEN,
      affected: 20,
      base: 30,
      pct: 66.7,
      action: 'Put Buy above the fold.',
    });
    expect(findings[0].sentence).toBe(
      'Token page: 66.7% of 30 views end without a single click or open.',
    );
  });

  it('skips findings under the floors (exit rate, idle share, leak share, step loss)', () => {
    const input: InsightInput = {
      funnels: [funnel('trade', [100, 81, 80])],
      pages: [
        page('/', {
          views: 1000,
          exits: 240,
          knownViews: 1000,
          idleViews: 490,
          outboundViews: 30,
          newTabViews: 19,
          leakViews: 49,
        }),
      ],
    };
    expect(INSIGHT_FLOORS).toMatchObject({
      exitRate: 25,
      idlePct: 50,
      leakPct: 5,
      funnelPctLost: 20,
    });
    expect(buildInsights(input, none, 90).findings).toEqual([]);
  });

  it('ranks by people affected, numbers each finding, caps the list at 6', () => {
    const pages = ['/a', '/b', '/c', '/d'].map((name, i) =>
      page(name, {
        views: 1000 - i * 100,
        exits: 600 - i * 100,
        knownViews: 1000 - i * 100,
        idleViews: 700 - i * 100,
        outboundViews: 100 - i * 10,
        newTabViews: 0,
        leakViews: 100 - i * 10,
        exitSplit: {
          bounced: 600 - i * 100,
          engaged: 0,
          external: 0,
          newTab: 0,
          unknown: 0,
        },
      }),
    );
    const input: InsightInput = {
      funnels: [funnel('trade', [2000, 200, 100]), funnel('x', [50, 10, 9])],
      pages,
    };
    const { findings, notEnoughData } = buildInsights(input, none, 90);
    expect(notEnoughData).toBe(false);
    expect(findings).toHaveLength(JOURNEY_LIMITS.INSIGHT_MAX_FINDINGS);
    expect(findings.map((f) => f.rank)).toEqual([1, 2, 3, 4, 5, 6]);
    // Sorted by affected, largest first.
    const affected = findings.map((f) => f.affected);
    expect([...affected].sort((a, b) => b - a)).toEqual(affected);
    expect(findings[0]).toMatchObject({
      kind: 'funnel',
      affected: 1800,
      pct: 90,
      subject: 'Funnel trade: Step 1 → Step 2',
    });
    // At most two of a kind; the small outbound leak still gets a place.
    expect(findings.filter((f) => f.kind === 'idle').length).toBeLessThan(3);
    expect(findings.filter((f) => f.kind === 'exits').length).toBeLessThan(3);
    expect(findings.filter((f) => f.kind === 'leak')).toHaveLength(1);
    expect(findings[findings.length - 1]).toMatchObject({
      kind: 'leak',
      page: '/a',
      affected: 100,
    });
  });

  it('keeps the nearest step when two funnels leave the same step', () => {
    const trade = funnel('trade', [1000, 100, 50]);
    const tokenPage = funnel('token-page', [1000, 400, 100]);
    trade.steps[1] = {
      ...trade.steps[1],
      event: 'token_buy_done',
      events: ['token_buy_done'],
    };
    const { findings } = buildInsights(
      { funnels: [trade, tokenPage], pages: [] },
      none,
      90,
    );
    const firstSteps = findings.filter((f) => f.subject.endsWith('Step 2'));
    expect(firstSteps).toHaveLength(1);
    expect(firstSteps[0]).toMatchObject({
      subject: 'Funnel token-page: Step 1 → Step 2',
      affected: 600,
      pct: 60,
    });
  });

  it('drops a second finding with the same page and the same fix', () => {
    const tokenPage = {
      id: 'token-page',
      label: 'Token page',
      steps: [
        {
          index: 0,
          label: 'Token page',
          event: 'token_view',
          events: ['token_view'],
          count: 100,
          lostFromPrevious: 0,
        },
        {
          index: 1,
          label: 'Opened Trade or Buy',
          event: 'token_buy_open',
          events: ['token_tab_trade', 'token_buy_open'],
          count: 20,
          lostFromPrevious: 80,
        },
      ],
    } as InsightFunnel;
    const { findings } = buildInsights(
      {
        funnels: [tokenPage],
        pages: [page(TOKEN, { views: 100, knownViews: 100, idleViews: 70 })],
      },
      none,
      90,
    );
    // Both say "Token page ... Put Buy above the fold"; the bigger one stays.
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: 'funnel', affected: 80 });
  });

  it('ignores a step that starts from "Any page"', () => {
    const input: InsightInput = {
      funnels: [funnel('wallet', [5000, 100, 90], 'page_view')],
      pages: [],
    };
    expect(buildInsights(input, none, 90).findings).toEqual([]);
  });

  it('names how most exits ended and suggests a matching action', () => {
    const input: InsightInput = {
      funnels: [],
      pages: [
        page('/users/:address', {
          views: 200,
          exits: 100,
          exitSplit: {
            bounced: 10,
            engaged: 20,
            external: 60,
            newTab: 10,
            unknown: 0,
          },
        }),
      ],
    };
    const [finding] = buildInsights(input, none, 7).findings;
    expect(finding.sentence).toBe(
      'Profile page: 100 of 200 views (50%) end the visit here. 60% of those left for another site.',
    );
    expect(finding.action).toBe('Check which outside links pull people away.');
  });

  it('counts a view that leaves both ways once, in this period and the one before', () => {
    const leaving = (leakViews: number): InsightInput => ({
      funnels: [],
      pages: [
        page('/post/:slug', {
          knownViews: 100,
          outboundViews: 30,
          newTabViews: 20,
          leakViews,
        }),
      ],
    });
    const [finding] = buildInsights(leaving(40), leaving(30), 7).findings;
    expect(finding).toMatchObject({
      kind: 'leak',
      affected: 40,
      pct: 40,
      sentence:
        'Post page: 40 of 100 views (40%) send people out: 30 to another site, 20 to a new tab.',
      change: { previousPct: 30, deltaPts: 10 },
    });
  });

  it('compares each finding with the previous period of equal length', () => {
    const current: InsightInput = {
      funnels: [],
      pages: [page(TOKEN, { views: 100, knownViews: 100, idleViews: 64 })],
    };
    const previous: InsightInput = {
      funnels: [],
      pages: [page(TOKEN, { views: 80, knownViews: 80, idleViews: 40 })],
    };
    const [finding] = buildInsights(current, previous, 90).findings;
    expect(finding.change).toEqual({
      previousPct: 50,
      deltaPts: 14,
      direction: 'up',
      better: false,
      text: 'Worse: up 14 points from 50% in the previous 90 days.',
    });

    const thin: InsightInput = {
      funnels: [],
      pages: [page(TOKEN, { views: 10, knownViews: 10, idleViews: 1 })],
    };
    expect(buildInsights(current, thin, 7).findings[0].change).toMatchObject({
      previousPct: null,
      direction: 'none',
      text: 'No comparison: too little data in the previous 7 days.',
    });
  });

  it('compares a funnel step with the same step in the previous period', () => {
    const current = { funnels: [funnel('trade', [100, 40, 20])], pages: [] };
    const previous = { funnels: [funnel('trade', [100, 70, 20])], pages: [] };
    const [step1] = buildInsights(current, previous, 30).findings;
    expect(step1.pct).toBe(60);
    expect(step1.change).toMatchObject({
      previousPct: 30,
      deltaPts: 30,
      direction: 'up',
      better: false,
    });
  });
});

describe('compareRate', () => {
  it('reads a drop as better, a small change as flat, with words and an arrow direction', () => {
    expect(compareRate(40, 50, 30)).toMatchObject({
      direction: 'down',
      better: true,
      text: 'Better: down 10 points from 50% in the previous 30 days.',
    });
    expect(compareRate(50.4, 50, 1)).toMatchObject({
      direction: 'flat',
      better: null,
      text: 'About the same as the previous 1 day (50%).',
    });
  });
});

describe('insight helpers', () => {
  it('labels known pages with their route pattern', () => {
    expect(pageLabel(TOKEN)).toBe('Token page (/trends/tokens/:tokenName)');
    expect(pageLabel('/x/:id')).toBe('/x/:id');
  });

  it('shapes a SQL row and uses bind parameters only', () => {
    expect(
      toInsightPageRow({
        page: '/',
        views: '5',
        exits: 2,
        known_views: 4,
        idle_views: 3,
        outbound_views: 1,
        new_tab_views: 0,
        leak_views: 1,
        exits_bounced: 1,
        exits_engaged: 1,
      }),
    ).toEqual(
      page('/', {
        views: 5,
        exits: 2,
        knownViews: 4,
        idleViews: 3,
        outboundViews: 1,
        leakViews: 1,
        exitSplit: {
          bounced: 1,
          engaged: 1,
          external: 0,
          newTab: 0,
          unknown: 0,
        },
      }),
    );
    expect(INSIGHT_PAGES_SQL).toContain('HAVING COUNT(*) >= $5');
    expect(INSIGHT_PAGES_SQL).not.toMatch(/'\$\{|\$\{/);
  });

  it('builds the previous period with the same length, ending the day before', () => {
    const range = resolveJourneyRange(
      undefined,
      undefined,
      new Date('2026-10-30T15:00:00Z'),
    );
    const previous = previousJourneyRange(range);
    expect(previous).toMatchObject({
      start_date: '2026-05-04',
      end_date: '2026-08-01',
    });
    expect(previous.to.toISOString()).toBe(range.from.toISOString());
    expect(previous.to.getTime() - previous.from.getTime()).toBe(
      range.to.getTime() - range.from.getTime(),
    );
  });
});
