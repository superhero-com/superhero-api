import { BadRequestException } from '@nestjs/common';
import {
  buildPathGraph,
  PATH_OTHER_PAGES,
  resolveEntryPage,
  resolvePathDepth,
  resolveSkipOnePage,
} from './journey-paths';

describe('resolveSkipOnePage', () => {
  it('is off unless asked for', () => {
    expect(resolveSkipOnePage(undefined)).toBe(false);
    expect(resolveSkipOnePage('')).toBe(false);
    expect(resolveSkipOnePage('false')).toBe(false);
    expect(resolveSkipOnePage('0')).toBe(false);
    expect(resolveSkipOnePage('true')).toBe(true);
    expect(resolveSkipOnePage('1')).toBe(true);
  });

  it('rejects anything else', () => {
    expect(() => resolveSkipOnePage('yes')).toThrow(BadRequestException);
  });
});

describe('resolvePathDepth', () => {
  it('defaults to 4 steps', () => {
    expect(resolvePathDepth(undefined)).toBe(4);
    expect(resolvePathDepth('')).toBe(4);
  });

  it.each(['1', '6', '2.5', 'four', '-3'])('rejects %s', (value) => {
    expect(() => resolvePathDepth(value)).toThrow(BadRequestException);
  });

  it('accepts 2 to 5', () => {
    expect([2, 3, 4, 5].map((d) => resolvePathDepth(String(d)))).toEqual([
      2, 3, 4, 5,
    ]);
  });
});

describe('resolveEntryPage', () => {
  it('passes a route pattern or (other) through', () => {
    expect(resolveEntryPage('/users/:address')).toBe('/users/:address');
    expect(resolveEntryPage('(other)')).toBe('(other)');
    expect(resolveEntryPage(undefined)).toBeNull();
  });

  it.each(["/x'; drop table", 'trends', `/${'a'.repeat(120)}`])(
    'rejects %s',
    (value) => {
      expect(() => resolveEntryPage(value)).toThrow(BadRequestException);
    },
  );
});

describe('buildPathGraph', () => {
  const rows = [
    { pages: ['/', '/trends', null], continued: false, visits: 6 },
    {
      pages: ['/', '/trends', '/trends/tokens/:tokenName'],
      continued: true,
      visits: 3,
    },
    { pages: ['/', null, null], continued: false, visits: 5 },
    { pages: ['/users/:address', null, null], continued: false, visits: 4 },
    { pages: ['/users/:address', '/', null], continued: false, visits: 2 },
  ];

  it('builds nodes per step with visits and how many ended there', () => {
    const graph = buildPathGraph(rows, 3);
    expect(graph.visits).toBe(20);
    const root = graph.nodes.find((n) => n.id === '1:/');
    expect(root).toMatchObject({ visits: 14, ended: 5, pctEnded: 35.7 });
    const profile = graph.nodes.find((n) => n.id === '1:/users/:address');
    expect(profile).toMatchObject({ visits: 6, ended: 4 });
    const trends = graph.nodes.find((n) => n.id === '2:/trends');
    expect(trends).toMatchObject({ visits: 9, ended: 6 });
  });

  it('does not count a visit that went past the last step as ended', () => {
    const graph = buildPathGraph(rows, 3);
    const token = graph.nodes.find(
      (n) => n.id === '3:/trends/tokens/:tokenName',
    );
    expect(token).toMatchObject({ visits: 3, ended: 0 });
    expect(graph.steps).toEqual([
      { step: 1, visits: 20, ended: 9 },
      { step: 2, visits: 11, ended: 8 },
      { step: 3, visits: 3, ended: 0 },
    ]);
  });

  it('adds up links between consecutive steps', () => {
    const graph = buildPathGraph(rows, 3);
    expect(graph.links).toEqual([
      { source: '1:/', target: '2:/trends', visits: 9 },
      { source: '2:/trends', target: '3:/trends/tokens/:tokenName', visits: 3 },
      { source: '1:/users/:address', target: '2:/', visits: 2 },
    ]);
    // Visits into a node equal the links into it.
    for (const node of graph.nodes.filter((n) => n.step > 1)) {
      const into = graph.links
        .filter((l) => l.target === node.id)
        .reduce((sum, l) => sum + l.visits, 0);
      expect(into).toBe(node.visits);
    }
  });

  it('lists the most common paths with their share', () => {
    const graph = buildPathGraph(rows, 3);
    expect(graph.topPaths[0]).toEqual({
      pages: ['/', '/trends'],
      continued: false,
      visits: 6,
      pctOfVisits: 30,
    });
    expect(graph.topPaths[1].pages).toEqual(['/']);
    const long = graph.topPaths.find((p) => p.pages.length === 3);
    expect(long).toMatchObject({ continued: true, visits: 3 });
  });

  it('lists paths with the same visits in the same order every time', () => {
    const tied = [
      { pages: ['/', '/b', null], continued: false, visits: 2 },
      { pages: ['/', '/a', null], continued: false, visits: 2 },
      { pages: ['/', '/a', '/c'], continued: false, visits: 2 },
      { pages: ['/', '/a', '/c'], continued: true, visits: 2 },
    ];
    const order = (rows: typeof tied) =>
      buildPathGraph(rows, 3).topPaths.map((p) => [p.pages, p.continued]);
    expect(order(tied)).toEqual(order([...tied].reverse()));
  });

  it('puts grouped pages last in their step', () => {
    const graph = buildPathGraph(
      [
        { pages: [PATH_OTHER_PAGES, null], continued: false, visits: 50 },
        { pages: ['/', null], continued: false, visits: 2 },
      ],
      2,
    );
    expect(graph.nodes.map((n) => n.page)).toEqual(['/', PATH_OTHER_PAGES]);
  });

  it('returns an empty graph for no rows', () => {
    const graph = buildPathGraph([], 4);
    expect(graph).toMatchObject({
      visits: 0,
      nodes: [],
      links: [],
      topPaths: [],
    });
    expect(graph.steps).toHaveLength(4);
  });
});
