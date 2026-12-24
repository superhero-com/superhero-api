import { BadRequestException } from '@nestjs/common';
import {
  JOURNEY_EVENTS,
  JOURNEY_FUNNELS,
  JourneyFunnel,
  stepEvents,
} from './journey.constants';
import {
  buildFunnelSql,
  buildFunnelSteps,
  PAGE_FLOW_SQL,
  toPageFlowRow,
} from './journey-query.service';
import { resolveJourneyRange } from './journey-range';

describe('resolveJourneyRange', () => {
  const now = new Date('2026-10-30T15:00:00Z');

  it('defaults to the last 90 days including today', () => {
    const range = resolveJourneyRange(undefined, undefined, now);
    expect(range.start_date).toBe('2026-08-02');
    expect(range.end_date).toBe('2026-10-30');
    expect(range.from.toISOString()).toBe('2026-08-02T00:00:00.000Z');
    expect(range.to.toISOString()).toBe('2026-10-31T00:00:00.000Z');
  });

  it('caps the range at 180 days by moving the start, not the end', () => {
    const range = resolveJourneyRange('2025-01-01', '2026-10-30', now);
    expect(range.start_date).toBe('2026-05-04');
    expect(range.end_date).toBe('2026-10-30');
    expect(range.from.toISOString()).toBe('2026-05-04T00:00:00.000Z');
    expect(range.to.toISOString()).toBe('2026-10-31T00:00:00.000Z');
  });

  it.each([
    ['2026-13-01', undefined],
    ['2026-02-30', undefined],
    ['yesterday', undefined],
    [undefined, '30-10-2026'],
    ['2026-10-10', '2026-10-01'],
  ])('rejects %s .. %s', (start, end) => {
    expect(() => resolveJourneyRange(start, end, now)).toThrow(
      BadRequestException,
    );
  });
});

describe('JOURNEY_FUNNELS', () => {
  it('never joins steps across the X sign-in redirect', () => {
    // The journey id is per page load, so x_connect_start and x_connected
    // always carry different ids and can't sit in one funnel.
    for (const funnel of JOURNEY_FUNNELS) {
      const events = funnel.steps.map((s) => s.event);
      expect(
        events.includes('x_connect_start') && events.includes('x_connected'),
      ).toBe(false);
    }
  });

  it('never repeats an event in a funnel, or a step would match itself', () => {
    for (const funnel of JOURNEY_FUNNELS) {
      const events = funnel.steps.flatMap((s) => stepEvents(s));
      expect(new Set(events).size).toBe(events.length);
    }
  });

  it('every event a step accepts is on the allowlist', () => {
    for (const funnel of JOURNEY_FUNNELS) {
      for (const step of funnel.steps) {
        expect(stepEvents(step)).toContain(step.event);
        for (const event of stepEvents(step)) {
          expect(JOURNEY_EVENTS).toContain(event);
        }
      }
    }
  });

  it('token page funnel: opening Trade (mobile) or the buy form (desktop) is one step', () => {
    const funnel = JOURNEY_FUNNELS.find((f) => f.id === 'token-page');
    expect(funnel.steps.map((s) => stepEvents(s))).toEqual([
      ['token_view'],
      ['token_tab_trade', 'token_buy_open'],
      ['token_buy_done'],
    ]);
  });
});

describe('toPageFlowRow', () => {
  it('splits exits four ways and turns action counts into a share of views', () => {
    const row = toPageFlowRow({
      page: '/trends/tokens/:tokenName',
      views: '8',
      visitors: '5',
      exits: '4',
      exits_bounced: 1,
      exits_engaged: 1,
      exits_external: 1,
      exits_new_tab: 1,
      engaged_views: 6,
      next_pages: '[{"page":"/post/:slug","count":3}]',
      actions: [
        { event: 'token_tab_trade', count: 5, views: 4 },
        { event: 'earn_ae_card_click', count: 1, views: 1 },
      ],
    });
    expect(row).toMatchObject({
      views: 8,
      exits: 4,
      exitRate: 50,
      exitSplit: {
        bounced: 1,
        engaged: 1,
        external: 1,
        newTab: 1,
      },
      engagedViews: 6,
      nextPages: [{ page: '/post/:slug', count: 3 }],
    });
    expect(row.actions).toEqual([
      {
        event: 'token_tab_trade',
        count: 5,
        views: 4,
        pctOfViews: 50,
      },
      {
        event: 'earn_ae_card_click',
        count: 1,
        views: 1,
        pctOfViews: 12.5,
      },
    ]);
  });

  it('reads an older row with no split or actions as zeros', () => {
    const row = toPageFlowRow({
      page: '/',
      views: 2,
      visitors: 2,
      exits: 0,
    });
    expect(row.exitSplit).toEqual({
      unknown: 0,
      bounced: 0,
      engaged: 0,
      external: 0,
      newTab: 0,
    });
    expect(row.actions).toEqual([]);
    expect(row.nextPages).toEqual([]);
  });
});

describe('buildFunnelSteps', () => {
  // Only labels matter to the math; editing a real funnel must not break it.
  const mathFunnel: JourneyFunnel = {
    id: 'math',
    label: 'Math fixture',
    steps: [
      'Profile page',
      'Clicked Edit',
      'Claim Superhero account',
      'Connect X',
      'X connected',
      'Posted',
      'Created a token',
    ].map((label) => ({ label, event: 'page_view' })),
  };

  it('computes % of start, % kept, lost and % lost per step', () => {
    const { steps } = buildFunnelSteps(
      mathFunnel,
      [1000, 650, 300, 240, 180, 90, 9],
      [null, 12, 60, 30, 45, 600, 3600],
    );
    expect(steps[0]).toMatchObject({
      label: 'Profile page',
      count: 1000,
      pctOfStart: 100,
      pctKeptFromPrevious: null,
      lostFromPrevious: 0,
      pctLostFromPrevious: null,
    });
    expect(steps[1]).toMatchObject({
      label: 'Clicked Edit',
      count: 650,
      pctOfStart: 65,
      pctKeptFromPrevious: 65,
      lostFromPrevious: 350,
      pctLostFromPrevious: 35,
      medianSecondsFromPrevious: 12,
    });
    expect(steps[2]).toMatchObject({
      count: 300,
      pctOfStart: 30,
      pctKeptFromPrevious: 46.2,
      lostFromPrevious: 350,
      pctLostFromPrevious: 53.8,
    });
    expect(steps[6]).toMatchObject({ pctOfStart: 0.9, lostFromPrevious: 81 });
  });

  it('orders drop-offs by people lost, then by % lost', () => {
    const { topDropOffs } = buildFunnelSteps(
      mathFunnel,
      [1000, 650, 300, 240, 180, 90, 9],
      [],
    );
    // 350 lost twice: the step that lost a larger share comes first.
    expect(topDropOffs.slice(0, 3)).toEqual([
      {
        fromIndex: 1,
        toIndex: 2,
        from: 'Clicked Edit',
        to: 'Claim Superhero account',
        lost: 350,
        pctLost: 53.8,
      },
      {
        fromIndex: 0,
        toIndex: 1,
        from: 'Profile page',
        to: 'Clicked Edit',
        lost: 350,
        pctLost: 35,
      },
      {
        fromIndex: 4,
        toIndex: 5,
        from: 'X connected',
        to: 'Posted',
        lost: 90,
        pctLost: 50,
      },
    ]);
  });

  it('handles an empty funnel without dividing by zero', () => {
    const { steps, topDropOffs } = buildFunnelSteps(mathFunnel, [], []);
    expect(steps.every((s) => s.count === 0 && s.pctOfStart === 0)).toBe(true);
    expect(steps[1].pctLostFromPrevious).toBeNull();
    expect(topDropOffs).toEqual([]);
  });
});

describe('buildFunnelSql', () => {
  it('chains one CTE per step, each at or after the previous match', () => {
    const sql = buildFunnelSql(3);
    expect(sql).toContain('s1 AS');
    expect(sql).toContain('s3 AS');
    expect(sql).not.toContain('s4 AS');
    expect(sql).toContain('e.occurred_at >= p.t');
    expect(sql).toContain('e.event = ANY($5::varchar[])');
    expect(sql).toContain('event = ANY($3::varchar[])');
  });

  it('bounds every later step by the range start, so its index scan starts there', () => {
    expect(buildFunnelSql(3).match(/e\.occurred_at >= \$1/g)).toHaveLength(2);
  });
});

describe('PAGE_FLOW_SQL', () => {
  it('materialises next_ranked, so the per-page lookup does not rescan the range', () => {
    expect(PAGE_FLOW_SQL).toContain('next_ranked AS MATERIALIZED');
  });

  it('reads the range once and ties every event to the page view before it', () => {
    expect(PAGE_FLOW_SQL.match(/FROM journey_events/g)).toHaveLength(1);
    expect(PAGE_FLOW_SQL).toContain(
      "COUNT(*) FILTER (WHERE event = 'page_view') OVER",
    );
  });
});
