import { CURRENCIES } from '@/configs';
import BigNumber from 'bignumber.js';
import { TokenFiatRefreshService } from './token-fiat-refresh.service';

const fullRates = (amount: BigNumber) =>
  Object.fromEntries([
    ['ae', amount],
    ...CURRENCIES.map(({ code }) => [code, amount.multipliedBy(2)]),
  ]);

// Every currency but one, so a check that needs only some rates would pass.
const ratesMissingOne = (amount: BigNumber) => ({
  ...fullRates(amount),
  [CURRENCIES[CURRENCIES.length - 1].code]: null,
});

describe('TokenFiatRefreshService', () => {
  let service: TokenFiatRefreshService;
  let tokensRepository: { count: jest.Mock; query: jest.Mock };
  let aePricingService: { getPriceData: jest.Mock };
  let gateway: { handleTokenUpdated: jest.Mock };
  let wait: jest.SpyInstance;
  let warnLog: jest.SpyInstance;
  let rows: Array<Record<string, string>>;
  let updated: Set<string>;

  beforeEach(() => {
    rows = [
      {
        sale_address: 'ct_a',
        price: '0.000000063',
        sell_price: '0.00000006',
        market_cap: '0.000063',
      },
      { sale_address: 'ct_b', price: '2', sell_price: '1', market_cap: '20' },
    ];
    updated = new Set(['ct_a', 'ct_b']);
    tokensRepository = {
      count: jest.fn(async () => rows.length),
      query: jest.fn(async (sql: string, params: any[]) => {
        if (sql.includes('SELECT')) {
          const [cursor, limit] = params;
          return rows
            .filter((row) => row.sale_address > cursor)
            .slice(0, limit);
        }
        return [[], updated.has(params[0]) ? 1 : 0];
      }),
    };
    aePricingService = {
      getPriceData: jest.fn(async (amount: BigNumber) => fullRates(amount)),
    };
    gateway = { handleTokenUpdated: jest.fn() };
    service = new TokenFiatRefreshService(
      tokensRepository as any,
      aePricingService as any,
      gateway as any,
    );
    wait = jest.spyOn(service as any, 'wait').mockResolvedValue(undefined);
    jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    warnLog = jest
      .spyOn((service as any).logger, 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const updates = () =>
    tokensRepository.query.mock.calls.filter(([sql]) => sql.includes('UPDATE'));

  it('rewrites fiat from the stored amounts, guarded by those amounts', async () => {
    const result = await service.refreshAll(0);

    expect(result).toEqual({ written: 2, skipped: 0, stoppedEarly: false });
    // The guard itself is checked against Postgres, per column.
    const [, params] = updates()[0];
    expect(params).toEqual([
      'ct_a',
      JSON.stringify(fullRates(new BigNumber('0.000000063'))),
      JSON.stringify(fullRates(new BigNumber('0.00000006'))),
      JSON.stringify(fullRates(new BigNumber('0.000063'))),
      '0.000000063',
      '0.00000006',
      '0.000063',
    ]);
    // BigNumber's JSON form, as the full re-read stores it.
    expect(JSON.parse(params[1]).ae).toBe('6.3e-8');
  });

  it('broadcasts only the tokens it wrote', async () => {
    updated.delete('ct_a');

    const result = await service.refreshAll(0);

    expect(result).toEqual({ written: 1, skipped: 1, stoppedEarly: false });
    expect(warnLog).toHaveBeenCalledWith(
      'TokenFiatRefresh: wrote 1, skipped 1 of 2 tokens in 0 min',
    );
    expect(gateway.handleTokenUpdated).toHaveBeenCalledTimes(1);
    expect(gateway.handleTokenUpdated).toHaveBeenCalledWith({
      sale_address: 'ct_b',
      data: expect.objectContaining({
        price: new BigNumber(2),
        price_data: fullRates(new BigNumber(2)),
        market_cap_data: fullRates(new BigNumber(20)),
      }),
    });
  });

  it('skips the run when the rates are incomplete', async () => {
    aePricingService.getPriceData.mockImplementation(async (amount) =>
      ratesMissingOne(amount),
    );

    await expect(service.refreshAll(0)).resolves.toBeNull();
    expect(updates()).toHaveLength(0);
    expect(warnLog).not.toHaveBeenCalled();
  });

  it('stops before writing nulls when the rates go missing mid-run', async () => {
    // The probe and ct_a's three amounts, then ct_b's price; its other two
    // amounts miss a rate.
    for (let call = 0; call < 5; call++) {
      aePricingService.getPriceData.mockImplementationOnce(async (amount) =>
        fullRates(amount),
      );
    }
    aePricingService.getPriceData.mockImplementation(async (amount) =>
      ratesMissingOne(amount),
    );

    const result = await service.refreshAll(0);

    expect(result).toEqual({ written: 1, skipped: 0, stoppedEarly: true });
    expect(updates().map(([, params]) => params[0])).toEqual(['ct_a']);
    expect(gateway.handleTokenUpdated).toHaveBeenCalledTimes(1);
    // The error says it stopped; no summary claims a finished run.
    expect(warnLog).not.toHaveBeenCalled();
  });

  it('spreads the writes over the given time', async () => {
    jest.replaceProperty(TokenFiatRefreshService as any, 'BATCH_SIZE', 1);
    wait.mockRestore();
    jest.useFakeTimers({ now: 1_000 });
    let settled = false;
    const run = service.refreshAll(60_000).finally(() => {
      settled = true;
    });
    const broadcasts = () => gateway.handleTokenUpdated.mock.calls.length;

    // Two tokens over 60 s: one at the start, one 30 s later.
    await jest.advanceTimersByTimeAsync(0);
    expect(broadcasts()).toBe(1);
    await jest.advanceTimersByTimeAsync(29_999);
    expect(broadcasts()).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(broadcasts()).toBe(2);
    await jest.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await expect(run).resolves.toMatchObject({ written: 2 });
  });

  it('runs one refresh at a time', async () => {
    let release: () => void = () => undefined;
    tokensRepository.count.mockReturnValueOnce(
      new Promise((resolve) => {
        release = () => resolve(rows.length);
      }),
    );

    const first = service.refreshAll(0);
    await expect(service.refreshAll(0)).resolves.toBeNull();
    release();
    await expect(first).resolves.toMatchObject({ written: 2 });
  });

  it('runs again after a failed run', async () => {
    tokensRepository.count.mockRejectedValueOnce(new Error('db down'));

    await expect(service.refreshAll(0)).rejects.toThrow('db down');
    await expect(service.refreshAll(0)).resolves.toMatchObject({ written: 2 });
  });
});
