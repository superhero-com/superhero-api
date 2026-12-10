import { ServiceUnavailableException } from '@nestjs/common';
import moment from 'moment';
import { MAX_SERIES_POINTS, PortfolioService } from './portfolio.service';
import { batchTimestampToAeHeight } from '@/utils/getBlochHeight';
import { DailyPnlWindow, TokenPnlResult } from './bcl-pnl.service';
import { fetchJson } from '@/utils/common';

jest.mock('@/utils/getBlochHeight', () => ({
  batchTimestampToAeHeight: jest.fn(),
}));

jest.mock('@/utils/common', () => ({
  fetchJson: jest.fn(),
}));

describe('PortfolioService', () => {
  const basePnlResult: TokenPnlResult = {
    pnls: {},
    totalCostBasisAe: 0,
    totalCostBasisUsd: 0,
    totalCurrentValueAe: 0,
    totalCurrentValueUsd: 0,
    totalGainAe: 0,
    totalGainUsd: 0,
  };

  const createService = () => {
    const aeSdkService = {
      sdk: {
        getBalance: jest.fn(),
        getHeight: jest.fn(),
      },
    };
    const coinGeckoService = {
      getHistoricalPrice: jest.fn(),
      getPriceData: jest.fn(),
    };
    const coinHistoricalPriceService = {
      // Default: no DB data -> falls back to coinGeckoService.getHistoricalPrice
      getHistoricalPriceData: jest.fn().mockResolvedValue([]),
    };
    const bclPnlService = {
      calculateTokenPnls: jest.fn(),
      calculateTokenPnlsBatch: jest.fn(),
      calculateDailyPnlBatch: jest.fn(),
    };

    const service = new PortfolioService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      aeSdkService as any,
      coinGeckoService as any,
      coinHistoricalPriceService as any,
      bclPnlService as any,
    );

    return {
      service,
      aeSdkService,
      coinGeckoService,
      coinHistoricalPriceService,
      bclPnlService,
    };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (fetchJson as jest.Mock).mockResolvedValue(null);
  });

  it('limits concurrent balance fetches to snapshotConcurrency', async () => {
    const { service, aeSdkService, coinGeckoService, bclPnlService } =
      createService();

    // Assign heights that land in different 300-block buckets so each
    // snapshot triggers its own getBalance call (bucket = i * 300).
    (batchTimestampToAeHeight as jest.Mock).mockImplementation(
      async (timestamps: number[]) => {
        const map = new Map<number, number>();
        timestamps.forEach((ts, i) => map.set(ts, i * 300));
        return map;
      },
    );

    coinGeckoService.getHistoricalPrice.mockResolvedValue([
      [Date.UTC(2026, 0, 10), 10],
      [Date.UTC(2026, 0, 1), 1],
    ]);
    coinGeckoService.getPriceData.mockResolvedValue({ usd: 10 });

    // PNL batch covers the exact heights assigned above (i * 300)
    bclPnlService.calculateTokenPnlsBatch.mockImplementation(
      async (_addr: string, heights: number[]) => {
        const map = new Map<number, TokenPnlResult>();
        heights.forEach((h) => map.set(h, basePnlResult));
        return map;
      },
    );

    let inFlight = 0;
    let maxInFlight = 0;
    aeSdkService.sdk.getBalance.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return '1000000000000000000';
    });

    const startDate = moment.utc('2026-01-01T00:00:00.000Z');
    const endDate = moment.utc('2026-01-10T00:00:00.000Z');

    const snapshots = await service.getPortfolioHistory('ak_test', {
      startDate,
      endDate,
      interval: 86400,
    });

    expect(snapshots).toHaveLength(10);
    expect(bclPnlService.calculateTokenPnlsBatch).toHaveBeenCalledTimes(1);
    expect(aeSdkService.sdk.getBalance).toHaveBeenCalledTimes(10);
    expect(maxInFlight).toBeLessThanOrEqual(15);
  });

  it('deduplicates block heights so balance and PNL are only fetched once per unique height', async () => {
    const { service, aeSdkService, coinGeckoService, bclPnlService } =
      createService();

    (batchTimestampToAeHeight as jest.Mock).mockImplementation(
      async (timestamps: number[]) => {
        const map = new Map<number, number>();
        timestamps.forEach((ts) => map.set(ts, 123));
        return map;
      },
    );

    coinGeckoService.getHistoricalPrice.mockResolvedValue([
      [Date.UTC(2026, 0, 3), 3],
      [Date.UTC(2026, 0, 1), 1],
      [Date.UTC(2026, 0, 2), 2],
    ]);
    coinGeckoService.getPriceData.mockResolvedValue({ usd: 99 });

    const pnlMap = new Map([[123, basePnlResult]]);
    bclPnlService.calculateTokenPnlsBatch.mockResolvedValue(pnlMap);

    aeSdkService.sdk.getBalance.mockResolvedValue('1000000000000000000');

    const snapshots = await service.getPortfolioHistory('ak_test', {
      startDate: moment.utc('2026-01-01T00:00:00.000Z'),
      endDate: moment.utc('2026-01-03T00:00:00.000Z'),
      interval: 86400,
    });

    expect(snapshots).toHaveLength(3);
    expect(aeSdkService.sdk.getBalance).toHaveBeenCalledTimes(1);
    expect(bclPnlService.calculateTokenPnlsBatch).toHaveBeenCalledTimes(1);
    expect(bclPnlService.calculateTokenPnlsBatch).toHaveBeenCalledWith(
      'ak_test',
      [123],
      false,
    );
    expect(snapshots.map((snapshot) => snapshot.ae_price)).toEqual([1, 2, 3]);
  });

  it('asks for the per-token PnL breakdown only when tokens_pnl is returned', async () => {
    const { service, aeSdkService, coinGeckoService, bclPnlService } =
      createService();

    (batchTimestampToAeHeight as jest.Mock).mockImplementation(
      async (timestamps: number[]) =>
        new Map(timestamps.map((ts) => [ts, 123])),
    );
    coinGeckoService.getHistoricalPrice.mockResolvedValue([
      [Date.UTC(2026, 0, 1), 1],
    ]);
    coinGeckoService.getPriceData.mockResolvedValue({ usd: 1 });
    aeSdkService.sdk.getBalance.mockResolvedValue('1000000000000000000');
    const tokenPnl = {
      current_unit_price: { ae: 2, usd: 4 },
      percentage: 100,
      invested: { ae: 1, usd: 2 },
      current_value: { ae: 2, usd: 4 },
      gain: { ae: 1, usd: 2 },
    };
    bclPnlService.calculateTokenPnlsBatch.mockResolvedValue(
      new Map([[123, { ...basePnlResult, pnls: { ct_token: tokenPnl } }]]),
    );

    const snapshots = await service.getPortfolioHistory('ak_test', {
      startDate: moment.utc('2026-01-01T00:00:00.000Z'),
      endDate: moment.utc('2026-01-01T00:00:00.000Z'),
      interval: 86400,
      includePnl: true,
      includeTokensPnl: true,
    });

    expect(bclPnlService.calculateTokenPnlsBatch).toHaveBeenCalledWith(
      'ak_test',
      [123],
      true,
    );
    expect(snapshots[0].tokens_pnl).toEqual({ ct_token: tokenPnl });
  });

  it('takes tokens_pnl from the daily map with range PnL and skips the cumulative breakdown', async () => {
    const { service, aeSdkService, coinGeckoService, bclPnlService } =
      createService();

    (batchTimestampToAeHeight as jest.Mock).mockImplementation(
      async (timestamps: number[]) =>
        new Map(timestamps.map((ts) => [ts, 123])),
    );
    coinGeckoService.getHistoricalPrice.mockResolvedValue([
      [Date.UTC(2026, 0, 1), 1],
    ]);
    coinGeckoService.getPriceData.mockResolvedValue({ usd: 1 });
    aeSdkService.sdk.getBalance.mockResolvedValue('1000000000000000000');
    const dailyTokenPnl = {
      current_unit_price: { ae: 2, usd: 4 },
      percentage: 50,
      invested: { ae: 2, usd: 4 },
      current_value: { ae: 0, usd: 0 },
      gain: { ae: 1, usd: 2 },
    };
    bclPnlService.calculateTokenPnlsBatch.mockResolvedValue(
      new Map([[123, basePnlResult]]),
    );
    bclPnlService.calculateDailyPnlBatch.mockImplementation(
      async (_addr: string, windows: DailyPnlWindow[]) =>
        new Map(
          windows.map((w) => [
            w.snapshotTs,
            { ...basePnlResult, pnls: { ct_token: dailyTokenPnl } },
          ]),
        ),
    );

    const snapshots = await service.getPortfolioHistory('ak_test', {
      startDate: moment.utc('2026-01-01T00:00:00.000Z'),
      endDate: moment.utc('2026-01-01T00:00:00.000Z'),
      interval: 86400,
      includePnl: true,
      useRangeBasedPnl: true,
      includeTokensPnl: true,
    });

    expect(bclPnlService.calculateTokenPnlsBatch).toHaveBeenCalledWith(
      'ak_test',
      [123],
      false,
    );
    expect(snapshots[0].tokens_pnl).toEqual({ ct_token: dailyTokenPnl });
  });

  it('surfaces a node-call failure as ServiceUnavailableException', async () => {
    const { service, aeSdkService, coinGeckoService, bclPnlService } =
      createService();

    (batchTimestampToAeHeight as jest.Mock).mockImplementation(
      async (timestamps: number[]) => {
        const map = new Map<number, number>();
        timestamps.forEach((ts) => map.set(ts, 123));
        return map;
      },
    );

    coinGeckoService.getHistoricalPrice.mockResolvedValue([
      [Date.UTC(2026, 0, 1), 1],
    ]);
    coinGeckoService.getPriceData.mockResolvedValue({ usd: 1 });
    bclPnlService.calculateTokenPnlsBatch.mockResolvedValue(new Map());
    aeSdkService.sdk.getBalance.mockRejectedValue(new Error('node timeout'));

    await expect(
      service.getPortfolioHistory('ak_test', {
        startDate: moment.utc('2026-01-01T00:00:00.000Z'),
        endDate: moment.utc('2026-01-01T00:00:00.000Z'),
        interval: 86400,
      }),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('buckets older block heights to multiples of 300 and reads the newest one exactly', async () => {
    const { service, aeSdkService, coinGeckoService, bclPnlService } =
      createService();

    (batchTimestampToAeHeight as jest.Mock).mockImplementation(
      async (timestamps: number[]) => {
        const heights = [100, 250, 350, 599];
        const map = new Map<number, number>();
        timestamps.forEach((ts, i) => map.set(ts, heights[i]));
        return map;
      },
    );

    coinGeckoService.getHistoricalPrice.mockResolvedValue([
      [Date.UTC(2026, 0, 4), 4],
      [Date.UTC(2026, 0, 1), 1],
      [Date.UTC(2026, 0, 2), 2],
      [Date.UTC(2026, 0, 3), 3],
    ]);
    coinGeckoService.getPriceData.mockResolvedValue({ usd: 5 });
    aeSdkService.sdk.getBalance.mockResolvedValue('1000000000000000000');

    bclPnlService.calculateTokenPnlsBatch.mockImplementation(
      async (_addr: string, heights: number[]) => {
        const map = new Map<number, TokenPnlResult>();
        heights.forEach((h) => map.set(h, basePnlResult));
        return map;
      },
    );

    const snapshots = await service.getPortfolioHistory('ak_test', {
      startDate: moment.utc('2026-01-01T00:00:00.000Z'),
      endDate: moment.utc('2026-01-04T00:00:00.000Z'),
      interval: 86400,
    });

    expect(snapshots).toHaveLength(4);
    expect(aeSdkService.sdk.getBalance).toHaveBeenCalledTimes(3);
    const calledHeights = aeSdkService.sdk.getBalance.mock.calls.map(
      ([, opts]: [any, any]) => opts.height,
    );
    expect(calledHeights).toEqual(expect.arrayContaining([0, 300, 599]));
  });

  describe('balance reads', () => {
    // Buckets 600 and 900 sit at least 100 blocks below the newest height 1250; bucket 1200 does not.
    const setup = (heights = [600, 950, 1210, 1250]) => {
      const created = createService();
      (batchTimestampToAeHeight as jest.Mock).mockImplementation(
        async (timestamps: number[]) =>
          new Map(timestamps.map((ts, i) => [ts, heights[i]])),
      );
      created.coinGeckoService.getHistoricalPrice.mockResolvedValue([
        [Date.UTC(2026, 0, 1), 1],
      ]);
      created.coinGeckoService.getPriceData.mockResolvedValue({ usd: 1 });
      created.bclPnlService.calculateTokenPnlsBatch.mockResolvedValue(
        new Map(),
      );
      const startDate = moment.utc('2026-01-01T00:00:00.000Z');
      const history = (address = 'ak_test') =>
        created.service.getPortfolioHistory(address, {
          startDate,
          endDate: startDate.clone().add(heights.length - 1, 'days'),
          interval: 86400,
        });
      const readHeights = () =>
        created.aeSdkService.sdk.getBalance.mock.calls.map(
          ([address, opts]: [string, any]) => `${address}@${opts.height}`,
        );
      return { ...created, history, readHeights };
    };
    const aeAtHeight = async (
      _address: string,
      { height }: { height: number },
    ) => `${height}000000000000000000`;
    const nodeError = (statusCode: number) =>
      Object.assign(new Error(`node answered ${statusCode}`), { statusCode });

    it('reads the unsettled bucket and the newest height again on the next request', async () => {
      const { aeSdkService, history, readHeights } = setup();
      aeSdkService.sdk.getBalance.mockImplementation(aeAtHeight);

      const first = await history();
      const second = await history();

      expect(readHeights()).toEqual([
        'ak_test@600',
        'ak_test@900',
        'ak_test@1200',
        'ak_test@1250',
        'ak_test@1200',
        'ak_test@1250',
      ]);
      expect(second.map((s) => s.ae_balance)).toEqual([600, 900, 1200, 1250]);
      expect(second).toEqual(first);

      await history('ak_other');
      expect(readHeights().slice(6)).toEqual([
        'ak_other@600',
        'ak_other@900',
        'ak_other@1200',
        'ak_other@1250',
      ]);
    });

    it('does not keep a failed read', async () => {
      const { aeSdkService, history, readHeights } = setup();
      aeSdkService.sdk.getBalance.mockRejectedValue(new Error('down'));
      await expect(history()).rejects.toThrow(ServiceUnavailableException);

      aeSdkService.sdk.getBalance.mockReset();
      aeSdkService.sdk.getBalance.mockResolvedValue('1000000000000000000');
      await history();

      expect(readHeights()).toEqual([
        'ak_test@600',
        'ak_test@900',
        'ak_test@1200',
        'ak_test@1250',
      ]);
    });

    it('falls back to the bucket start when the node has not reached the newest height', async () => {
      const { aeSdkService, history, readHeights } = setup();
      aeSdkService.sdk.getBalance.mockImplementation(
        async (address: string, opts: { height: number }) => {
          if (opts.height === 1250) throw nodeError(404);
          return aeAtHeight(address, opts);
        },
      );

      const snapshots = await history();

      expect(snapshots.map((s) => s.ae_balance)).toEqual([
        600, 900, 1200, 1200,
      ]);
      // The fallback shares the bucket read of the snapshot at 1210.
      expect(readHeights()).toEqual([
        'ak_test@600',
        'ak_test@900',
        'ak_test@1200',
        'ak_test@1250',
      ]);
    });

    // A lone snapshot is the profile headline's request shape.
    it.each([
      [1250, 1200],
      [1200, 900],
    ])(
      'answers a lone snapshot at %i from an older bucket while the node stays behind',
      async (newest, fallback) => {
        const { aeSdkService, history, readHeights } = setup([newest]);
        aeSdkService.sdk.getBalance.mockImplementation(
          async (address: string, opts: { height: number }) => {
            if (opts.height >= newest) throw nodeError(404);
            return aeAtHeight(address, opts);
          },
        );

        const snapshots = await history();

        expect(snapshots.map((s) => s.ae_balance)).toEqual([fallback]);
        expect(readHeights()).toEqual([
          `ak_test@${newest}`,
          `ak_test@${fallback}`,
        ]);
      },
    );

    it('does not fall back on other node errors at the newest height', async () => {
      const { aeSdkService, history } = setup();
      aeSdkService.sdk.getBalance.mockImplementation(
        async (address: string, opts: { height: number }) => {
          if (opts.height === 1250) throw nodeError(502);
          return aeAtHeight(address, opts);
        },
      );

      await expect(history()).rejects.toThrow(ServiceUnavailableException);
    });
  });

  it('calls calculateDailyPnlBatch with per-day windows when range PNL is requested', async () => {
    const { service, aeSdkService, coinGeckoService, bclPnlService } =
      createService();

    const ts1 = moment.utc('2026-01-01T00:00:00.000Z');
    const ts2 = moment.utc('2026-01-02T00:00:00.000Z');
    const ts3 = moment.utc('2026-01-03T00:00:00.000Z');

    (batchTimestampToAeHeight as jest.Mock).mockImplementation(
      async (timestamps: number[]) => {
        const map = new Map<number, number>();
        timestamps.forEach((ts, i) => map.set(ts, 100 + i));
        return map;
      },
    );
    coinGeckoService.getHistoricalPrice.mockResolvedValue([
      [Date.UTC(2026, 0, 3), 3],
      [Date.UTC(2026, 0, 1), 1],
      [Date.UTC(2026, 0, 2), 2],
    ]);
    coinGeckoService.getPriceData.mockResolvedValue({ usd: 5 });
    aeSdkService.sdk.getBalance.mockResolvedValue('1000000000000000000');

    bclPnlService.calculateTokenPnlsBatch.mockImplementation(
      async (_addr: string, heights: number[]) => {
        const map = new Map<number, TokenPnlResult>();
        heights.forEach((h) => map.set(h, basePnlResult));
        return map;
      },
    );

    bclPnlService.calculateDailyPnlBatch.mockImplementation(
      async (_addr: string, windows: DailyPnlWindow[]) => {
        const map = new Map<number, TokenPnlResult>();
        windows.forEach((w) => map.set(w.snapshotTs, basePnlResult));
        return map;
      },
    );

    const snapshots = await service.getPortfolioHistory('ak_test', {
      startDate: ts1,
      endDate: ts3,
      interval: 86400,
      includePnl: true,
      useRangeBasedPnl: true,
    });

    expect(snapshots).toHaveLength(3);

    // Cumulative map still uses calculateTokenPnlsBatch (once, totals only)
    expect(bclPnlService.calculateTokenPnlsBatch).toHaveBeenCalledTimes(1);
    expect(bclPnlService.calculateTokenPnlsBatch.mock.calls[0][2]).toBe(false);

    // Daily PnL now uses calculateDailyPnlBatch
    expect(bclPnlService.calculateDailyPnlBatch).toHaveBeenCalledTimes(1);
    const [, windows] = bclPnlService.calculateDailyPnlBatch.mock.calls[0] as [
      string,
      DailyPnlWindow[],
    ];
    expect(windows).toHaveLength(3);

    // First window: zero-width (dayStart === snapshotTs)
    expect(windows[0].snapshotTs).toBe(ts1.valueOf());
    expect(windows[0].dayStartTs).toBe(ts1.valueOf());

    // Second window: [ts1, ts2)
    expect(windows[1].snapshotTs).toBe(ts2.valueOf());
    expect(windows[1].dayStartTs).toBe(ts1.valueOf());

    // Third window: [ts2, ts3)
    expect(windows[2].snapshotTs).toBe(ts3.valueOf());
    expect(windows[2].dayStartTs).toBe(ts2.valueOf());
  });

  it('uses coin_historical_prices DB table when available, skipping CoinGecko', async () => {
    const {
      service,
      aeSdkService,
      coinGeckoService,
      coinHistoricalPriceService,
      bclPnlService,
    } = createService();

    (batchTimestampToAeHeight as jest.Mock).mockImplementation(
      async (timestamps: number[]) => {
        const map = new Map<number, number>();
        timestamps.forEach((ts, i) => map.set(ts, (i + 1) * 300));
        return map;
      },
    );

    coinHistoricalPriceService.getHistoricalPriceData.mockResolvedValue([
      [Date.UTC(2026, 0, 1), 1],
      [Date.UTC(2026, 0, 2), 2],
      [Date.UTC(2026, 0, 3), 3],
    ]);
    coinGeckoService.getPriceData.mockResolvedValue({ usd: 99 });

    bclPnlService.calculateTokenPnlsBatch.mockImplementation(
      async (_addr: string, heights: number[]) => {
        const map = new Map<number, TokenPnlResult>();
        heights.forEach((h) => map.set(h, basePnlResult));
        return map;
      },
    );
    aeSdkService.sdk.getBalance.mockResolvedValue('1000000000000000000');

    const snapshots = await service.getPortfolioHistory('ak_test', {
      startDate: moment.utc('2026-01-01T00:00:00.000Z'),
      endDate: moment.utc('2026-01-03T00:00:00.000Z'),
      interval: 86400,
    });

    expect(snapshots).toHaveLength(3);
    expect(coinGeckoService.getHistoricalPrice).not.toHaveBeenCalled();
    expect(
      coinHistoricalPriceService.getHistoricalPriceData,
    ).toHaveBeenCalledTimes(1);
    expect(snapshots.map((s) => s.ae_price)).toEqual([1, 2, 3]);
  });

  it('resolves chain names to account pubkeys before balance and pnl lookups', async () => {
    const {
      service,
      aeSdkService,
      coinGeckoService,
      coinHistoricalPriceService,
      bclPnlService,
    } = createService();

    (batchTimestampToAeHeight as jest.Mock).mockImplementation(
      async (timestamps: number[]) => {
        const map = new Map<number, number>();
        timestamps.forEach((ts) => map.set(ts, 300));
        return map;
      },
    );
    (fetchJson as jest.Mock).mockResolvedValue({
      owner: 'ak_owner',
      pointers: [{ key: 'account_pubkey', id: 'ak_resolved' }],
    });
    coinGeckoService.getPriceData.mockResolvedValue({ usd: 99 });
    coinHistoricalPriceService.getHistoricalPriceData.mockResolvedValue([
      [Date.UTC(2026, 0, 1), 1],
    ]);
    aeSdkService.sdk.getBalance.mockResolvedValue('1000000000000000000');
    bclPnlService.calculateTokenPnlsBatch.mockResolvedValue(
      new Map([[300, basePnlResult]]),
    );

    await service.getPortfolioHistory('mybtc.chain', {
      startDate: moment.utc('2026-01-01T00:00:00.000Z'),
      endDate: moment.utc('2026-01-01T00:00:00.000Z'),
      interval: 86400,
    });

    expect(fetchJson).toHaveBeenCalledWith(
      expect.stringContaining(
        'https://mainnet.aeternity.io/v3/names/mybtc.chain',
      ),
    );
    expect(aeSdkService.sdk.getBalance).toHaveBeenCalledWith(
      'ak_resolved',
      expect.objectContaining({ height: 300 }),
    );
    expect(bclPnlService.calculateTokenPnlsBatch).toHaveBeenCalledWith(
      'ak_resolved',
      [300],
      false,
    );
  });

  describe('getPnlTimeSeries', () => {
    it('calls calculateDailyPnlBatch and maps gain values', async () => {
      const { service, bclPnlService } = createService();

      const ts0 = moment('2026-01-01T00:00:00Z');
      const ts1 = moment('2026-01-02T00:00:00Z');
      const ts2 = moment('2026-01-03T00:00:00Z');

      const pnlMap = new Map([
        [ts1.valueOf(), { ...basePnlResult, totalGainAe: 5, totalGainUsd: 10 }],
        [ts2.valueOf(), { ...basePnlResult, totalGainAe: 3, totalGainUsd: 6 }],
      ]);
      bclPnlService.calculateDailyPnlBatch.mockResolvedValue(pnlMap);

      const result = await service.getPnlTimeSeries('ak_test', {
        startDate: ts0,
        endDate: ts2,
        interval: 86400,
      });

      expect(bclPnlService.calculateDailyPnlBatch).toHaveBeenCalledTimes(1);
      // Should NOT call any balance or block-height resolution
      expect(bclPnlService.calculateTokenPnlsBatch).not.toHaveBeenCalled();

      // ts0 has no entry in map → gain 0
      expect(result[0].gain).toEqual({ ae: 0, usd: 0 });
      expect(result[1].gain).toEqual({ ae: 5, usd: 10 });
      expect(result[2].gain).toEqual({ ae: 3, usd: 6 });
    });

    it('builds correct daily windows from timestamps', async () => {
      const { service, bclPnlService } = createService();
      bclPnlService.calculateDailyPnlBatch.mockResolvedValue(new Map());

      const start = moment('2026-01-01T00:00:00Z');
      const end = moment('2026-01-03T00:00:00Z');

      await service.getPnlTimeSeries('ak_test', {
        startDate: start,
        endDate: end,
        interval: 86400,
      });

      const [, windows]: [string, DailyPnlWindow[]] =
        bclPnlService.calculateDailyPnlBatch.mock.calls[0];

      // First window: zero-width (no sells can fall in an empty range)
      expect(windows[0].dayStartTs).toBe(windows[0].snapshotTs);
      // Second window: covers [day0, day1)
      expect(windows[1].dayStartTs).toBe(windows[0].snapshotTs);
      expect(windows[1].snapshotTs).toBe(windows[1].dayStartTs + 86400 * 1000);
    });

    it('returns empty array when start is after end', async () => {
      const { service, bclPnlService } = createService();
      bclPnlService.calculateDailyPnlBatch.mockResolvedValue(new Map());

      const result = await service.getPnlTimeSeries('ak_test', {
        startDate: moment('2026-01-10T00:00:00Z'),
        endDate: moment('2026-01-01T00:00:00Z'),
        interval: 86400,
      });

      expect(result).toEqual([]);
      expect(bclPnlService.calculateDailyPnlBatch).not.toHaveBeenCalled();
    });

    describe('point cap', () => {
      const DAY_MS = 86_400_000;
      const pointsFor = async (startDate: string, days: number) => {
        const { service, bclPnlService } = createService();
        bclPnlService.calculateDailyPnlBatch.mockResolvedValue(new Map());
        const start = moment.utc(startDate);
        const series = await service.getPnlTimeSeries('ak_test', {
          startDate: start,
          endDate: start.clone().add(days, 'days'),
          interval: 86400,
        });
        // The cap bounds the PnL query, not just the response.
        const [, windows]: [string, DailyPnlWindow[]] =
          bclPnlService.calculateDailyPnlBatch.mock.calls[0];
        expect(windows).toHaveLength(series.length);
        return series.map((p) => p.timestamp.valueOf());
      };

      it(`keeps the requested interval up to ${MAX_SERIES_POINTS} points`, async () => {
        const points = await pointsFor('2020-01-01', MAX_SERIES_POINTS - 1);

        expect(points).toHaveLength(MAX_SERIES_POINTS);
        expect(points[1] - points[0]).toBe(DAY_MS);
      });

      it('widens the interval by the smallest whole factor past the cap', async () => {
        const points = await pointsFor('2020-01-01', MAX_SERIES_POINTS);

        expect(points).toHaveLength(MAX_SERIES_POINTS / 2 + 1);
        expect(points[1] - points[0]).toBe(2 * DAY_MS);
      });

      it('covers a decades-long range up to its end within the cap', async () => {
        const start = Date.UTC(1999, 0, 1);
        const days = moment.utc('2026-11-01').diff(start, 'days');
        const points = await pointsFor('1999-01-01', days);
        const step = points[1] - points[0];

        expect(points.length).toBeLessThanOrEqual(MAX_SERIES_POINTS);
        expect(points[0]).toBe(start);
        expect(step % DAY_MS).toBe(0);
        expect(Date.UTC(2026, 10, 1) - points[points.length - 1]).toBeLessThan(
          step,
        );
      });
    });
  });

  it(`caps a history that has only a start date at ${MAX_SERIES_POINTS} snapshots`, async () => {
    const { service, aeSdkService, coinGeckoService, bclPnlService } =
      createService();
    (batchTimestampToAeHeight as jest.Mock).mockImplementation(
      async (timestamps: number[]) =>
        new Map(timestamps.map((ts) => [ts, 100])),
    );
    coinGeckoService.getHistoricalPrice.mockResolvedValue([
      [Date.UTC(2026, 0, 1), 1],
    ]);
    coinGeckoService.getPriceData.mockResolvedValue({ usd: 1 });
    aeSdkService.sdk.getBalance.mockResolvedValue('1000000000000000000');
    bclPnlService.calculateTokenPnlsBatch.mockResolvedValue(
      new Map([[100, basePnlResult]]),
    );
    bclPnlService.calculateDailyPnlBatch.mockResolvedValue(new Map());

    const snapshots = await service.getPortfolioHistory('ak_test', {
      startDate: moment.utc('1753-01-01T00:00:00.000Z'),
      interval: 86400,
      includePnl: true,
      useRangeBasedPnl: true,
    });

    const times = snapshots.map((s) => moment(s.timestamp).valueOf());
    const step = times[1] - times[0];
    expect(times.length).toBeLessThanOrEqual(MAX_SERIES_POINTS);
    expect(step % 86_400_000).toBe(0);
    expect(times.every((t, i) => i === 0 || t - times[i - 1] === step)).toBe(
      true,
    );
    expect(Date.now() - times[times.length - 1]).toBeLessThan(step);
    const [, windows]: [string, DailyPnlWindow[]] =
      bclPnlService.calculateDailyPnlBatch.mock.calls[0];
    expect(windows).toHaveLength(times.length);
  });

  describe('getCurrentPortfolioValue', () => {
    it('sums the live AE balance and current token holdings value at the latest height', async () => {
      const { service, aeSdkService, coinGeckoService, bclPnlService } =
        createService();

      aeSdkService.sdk.getBalance.mockResolvedValue('5000000000000000000'); // 5 AE
      aeSdkService.sdk.getHeight.mockResolvedValue(123456);
      coinGeckoService.getPriceData.mockResolvedValue({ usd: 2 });
      // Holdings are valued at currentHeight + 1 so the strict
      // `block_height < snapshot_height` rule includes current-block trades,
      // matching the tip-inclusive AE balance from getBalance.
      bclPnlService.calculateTokenPnls.mockResolvedValue({
        ...basePnlResult,
        totalCurrentValueAe: 10,
        totalCurrentValueUsd: 20,
      });

      const resultAe = await service.getCurrentPortfolioValue('ak_test', 'ae');
      expect(resultAe.value).toBeCloseTo(15); // 5 AE balance + 10 AE tokens
      expect(resultAe.timestamp).toBeInstanceOf(Date);

      const resultUsd = await service.getCurrentPortfolioValue(
        'ak_test',
        'usd',
      );
      expect(resultUsd.value).toBeCloseTo(30); // 5*2 + 20

      expect(bclPnlService.calculateTokenPnls).toHaveBeenCalledWith(
        'ak_test',
        123457,
      );
      expect(bclPnlService.calculateTokenPnlsBatch).not.toHaveBeenCalled();
      expect(aeSdkService.sdk.getBalance).toHaveBeenCalledWith('ak_test');
    });

    it('values tokens at zero when the account holds none', async () => {
      const { service, aeSdkService, coinGeckoService, bclPnlService } =
        createService();

      aeSdkService.sdk.getBalance.mockResolvedValue('1000000000000000000'); // 1 AE
      aeSdkService.sdk.getHeight.mockResolvedValue(999);
      coinGeckoService.getPriceData.mockResolvedValue({ usd: 3 });
      bclPnlService.calculateTokenPnls.mockResolvedValue(basePnlResult);

      const result = await service.getCurrentPortfolioValue('ak_test', 'ae');

      expect(result.value).toBeCloseTo(1);
    });

    it('surfaces a node-call failure as ServiceUnavailableException', async () => {
      const { service, aeSdkService } = createService();

      aeSdkService.sdk.getBalance.mockRejectedValue(new Error('node down'));
      aeSdkService.sdk.getHeight.mockResolvedValue(123456);

      await expect(
        service.getCurrentPortfolioValue('ak_test', 'ae'),
      ).rejects.toThrow(ServiceUnavailableException);
      await expect(
        service.getCurrentPortfolioValue('ak_test', 'ae'),
      ).rejects.toThrow(/AE node/);
    });

    it('does not blame the AE node when pricing is the dependency that failed', async () => {
      const { service, aeSdkService, coinGeckoService, bclPnlService } =
        createService();

      aeSdkService.sdk.getBalance.mockResolvedValue('1000000000000000000');
      aeSdkService.sdk.getHeight.mockResolvedValue(999);
      bclPnlService.calculateTokenPnls.mockResolvedValue(basePnlResult);
      coinGeckoService.getPriceData.mockRejectedValue(
        new Error('coingecko down'),
      );

      // Reporting a pricing outage as an AE-node outage sends operators to
      // the wrong dependency.
      await expect(
        service.getCurrentPortfolioValue('ak_test', 'usd'),
      ).rejects.toThrow(/price AE in USD/);
    });

    it('still answers an ae request when pricing is unavailable', async () => {
      const { service, aeSdkService, coinGeckoService, bclPnlService } =
        createService();

      aeSdkService.sdk.getBalance.mockResolvedValue('2000000000000000000');
      aeSdkService.sdk.getHeight.mockResolvedValue(999);
      bclPnlService.calculateTokenPnls.mockResolvedValue(basePnlResult);
      coinGeckoService.getPriceData.mockRejectedValue(
        new Error('coingecko down'),
      );

      // The AE price is only ever used for the USD figure, so it is not a
      // dependency of this answer at all.
      const result = await service.getCurrentPortfolioValue('ak_test', 'ae');

      expect(result.value).toBeCloseTo(2);
    });

    it('refuses to value a usd request at a zero AE price', async () => {
      const { service, aeSdkService, coinGeckoService, bclPnlService } =
        createService();

      aeSdkService.sdk.getBalance.mockResolvedValue('5000000000000000000');
      aeSdkService.sdk.getHeight.mockResolvedValue(999);
      bclPnlService.calculateTokenPnls.mockResolvedValue(basePnlResult);
      // Pricing degrades to null rates rather than throwing; the old `|| 0`
      // would have answered 0 USD for a 5 AE balance and called it success.
      coinGeckoService.getPriceData.mockResolvedValue({ usd: null });

      await expect(
        service.getCurrentPortfolioValue('ak_test', 'usd'),
      ).rejects.toThrow(ServiceUnavailableException);
    });
  });
});
