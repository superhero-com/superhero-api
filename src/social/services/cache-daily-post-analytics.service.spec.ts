import { CacheDailyPostAnalyticsService } from './cache-daily-post-analytics.service';

describe('CacheDailyPostAnalyticsService.getDateRangeAnalyticsLive', () => {
  let query: jest.Mock;
  let service: CacheDailyPostAnalyticsService;

  const dayRow = (day: Date, totalPosts: number, totalComments = 0) => ({
    day,
    total_posts: totalPosts,
    total_comments: totalComments,
    total_all: totalPosts + totalComments,
    total_unique_posters: 1,
    avg_comments_per_post: '0.5000',
  });

  beforeEach(() => {
    query = jest.fn();
    service = new CacheDailyPostAnalyticsService({} as any, { query } as any);
  });

  it('adds the daily counts to the count before the range', async () => {
    query
      .mockResolvedValueOnce([
        dayRow(new Date(2026, 10, 1), 2, 1),
        dayRow(new Date(2026, 10, 2), 0, 3),
        dayRow(new Date(2026, 10, 4), 4),
      ])
      .mockResolvedValueOnce([{ total: 10 }]);

    const result = await service.getDateRangeAnalyticsLive(
      new Date(2026, 10, 1, 15, 30),
      new Date(2026, 10, 4),
    );

    expect(result.map((row) => [row.date, row.cumulative_total_posts])).toEqual(
      [
        ['2026-11-01', 12],
        ['2026-11-02', 12],
        ['2026-11-04', 16],
      ],
    );
    expect(result[0]).toEqual({
      date: '2026-11-01',
      total_posts: 2,
      total_comments: 1,
      total_all: 3,
      total_unique_posters: 1,
      cumulative_total_posts: 12,
      avg_comments_per_post: 0.5,
    });

    expect(query).toHaveBeenCalledTimes(2);
    const [rangeSql, rangeParams] = query.mock.calls[0];
    const [baseSql, baseParams] = query.mock.calls[1];
    expect(rangeSql).not.toContain('sender_address =');
    expect(baseSql).not.toContain('sender_address');
    expect(baseSql).toContain('created_at < $1');
    expect(baseSql).toContain('post_id IS NULL');
    expect(baseSql).toContain('is_hidden = false');
    // The base count must stop exactly where the GROUP BY range starts.
    expect(baseParams).toEqual([rangeParams[0]]);
    expect(rangeParams[0]).toEqual(new Date(2026, 10, 1));
  });

  it('scopes both queries to the sender', async () => {
    query
      .mockResolvedValueOnce([dayRow(new Date(2026, 10, 1), 1)])
      .mockResolvedValueOnce([{ total: 3 }]);

    const result = await service.getDateRangeAnalyticsLive(
      new Date(2026, 10, 1),
      new Date(2026, 10, 1),
      'ak_sender',
    );

    expect(result.map((row) => row.cumulative_total_posts)).toEqual([4]);
    const [rangeSql, rangeParams] = query.mock.calls[0];
    const [baseSql, baseParams] = query.mock.calls[1];
    expect(rangeSql).toContain('sender_address = $3');
    expect(rangeParams[2]).toBe('ak_sender');
    expect(baseSql).toContain('sender_address = $2');
    expect(baseParams).toEqual([rangeParams[0], 'ak_sender']);
  });

  it('skips the base count when the range has no posts', async () => {
    query.mockResolvedValueOnce([]);

    await expect(
      service.getDateRangeAnalyticsLive(
        new Date(2026, 10, 1),
        new Date(2026, 10, 4),
      ),
    ).resolves.toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
