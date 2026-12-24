import { BclPnlService } from './bcl-pnl.service';

// What a real database can't show; the numbers are checked in
// bcl-pnl.service.integration.spec.ts.
describe('BclPnlService', () => {
  const DAY = 86_400_000;
  const DAY1 = Date.UTC(2026, 0, 1);
  const query = jest.fn();
  const service = new BclPnlService({ query } as any);

  const row = (fields: Record<string, unknown>) => ({
    current_holdings: '1',
    current_unit_price_ae: '1',
    ...fields,
  });
  /** Runs `work` and counts how often other work got a turn meanwhile. */
  const countTurns = async <T>(work: () => Promise<T>) => {
    let turns = 0;
    const countTurn = () => {
      turns++;
      timer = setImmediate(countTurn);
    };
    let timer = setImmediate(countTurn);
    const result = await work();
    clearImmediate(timer);
    return { result, turns };
  };

  beforeEach(() => query.mockReset());

  it('lets other work run while it goes through many tokens', async () => {
    const sales = Array.from({ length: 2500 }, (_, i) => `ct_${i}`);
    query
      .mockResolvedValueOnce(
        sales.map((sale_address) => row({ sale_address, block_height: 1 })),
      )
      .mockResolvedValueOnce([]);

    const { result, turns } = await countTurns(() =>
      service.calculateTokenPnlsBatch('ak_a', [200]),
    );

    expect(turns).toBeGreaterThanOrEqual(2);
    expect(Object.keys(result.get(200)!.pnls)).toEqual(sales);
  });

  it('lets other work run while it goes through many days', async () => {
    const windows = Array.from({ length: 30_000 }, (_, i) => ({
      snapshotTs: DAY1 + i * DAY,
      dayStartTs: DAY1 + (i - 1) * DAY,
    }));
    query.mockResolvedValue(
      windows.map(({ snapshotTs }) =>
        row({ sale_address: 'ct_a', snapshot_ts_ms: String(snapshotTs) }),
      ),
    );

    const { result, turns } = await countTurns(() =>
      service.calculateDailyPnlBatch('ak_a', windows),
    );

    expect(turns).toBeGreaterThanOrEqual(2);
    expect([...result.keys()]).toEqual(
      windows.map(({ snapshotTs }) => snapshotTs),
    );
    expect([...result.values()].filter(({ pnls }) => !pnls.ct_a)).toEqual([]);
  });

  it('asks once for many accounts and heights', async () => {
    query.mockResolvedValue([]);

    await service.calculateTokenPnlsBatchForAddresses(
      ['ak_a', 'ak_b', 'ak_c'],
      [100, 200],
    );

    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['trade', 0],
    ['price', 1],
  ])(
    'fails for a failed %s query only once the other one is done',
    async (_query, failed) => {
      const failure = new Error('timeout');
      let finishOther: (rows: unknown[]) => void;
      const other = new Promise((resolve) => (finishOther = resolve));
      query.mockImplementation(() =>
        query.mock.calls.length - 1 === failed
          ? Promise.reject(failure)
          : other,
      );
      const settled = jest.fn();

      const result = service.calculateTokenPnlsBatch('ak_a', [100, 200]);
      result.catch(settled);
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      finishOther!([]);

      await expect(result).rejects.toBe(failure);
    },
  );

  it('files a row under the first window within a second of it', async () => {
    query.mockResolvedValue(
      [
        ['ct_early', DAY1 - 1000],
        ['ct_late', DAY1 + 1000],
        ['ct_too_late', DAY1 + 1001],
        ['ct_too_early', DAY1 - 1001],
      ].map(([sale_address, ts]) =>
        row({ sale_address, snapshot_ts_ms: String(ts) }),
      ),
    );

    const days = await service.calculateDailyPnlBatch(
      'ak_a',
      [DAY1 + DAY, DAY1, DAY1 + 500].map((snapshotTs) => ({
        snapshotTs,
        dayStartTs: DAY1,
      })),
    );

    expect(
      [...days].map(([end, { pnls }]) => [end, Object.keys(pnls)]),
    ).toEqual([
      [DAY1 + DAY, []],
      [DAY1, ['ct_early', 'ct_late']],
      [DAY1 + 500, ['ct_too_late']],
    ]);
  });
});
