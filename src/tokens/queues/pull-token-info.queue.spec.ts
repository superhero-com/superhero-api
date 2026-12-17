import BigNumber from 'bignumber.js';
import { PullTokenInfoQueue } from './pull-token-info.queue';

describe('PullTokenInfoQueue', () => {
  const saleAddress = 'ct_sale' as any;
  let holdersQueue: { add: jest.Mock };
  let tokenService: {
    getToken: jest.Mock;
    syncTokenPrice: jest.Mock;
    hasStoredHolders: jest.Mock;
  };
  let tokenRefreshState: {
    markVersion: jest.Mock;
    clearMark: jest.Mock;
    recordShadowHit: jest.Mock;
  };
  let processor: PullTokenInfoQueue;
  let errorLog: jest.SpyInstance;
  let warnLog: jest.SpyInstance;

  const storedToken = (
    stored: { total_supply: string; holders_count: number },
    extra: Record<string, unknown> = {},
  ) => ({
    sale_address: saleAddress,
    holders_count: stored.holders_count,
    total_supply: new BigNumber(stored.total_supply),
    ...extra,
  });

  const run = async (
    stored: { total_supply: string; holders_count: number } | null,
    live: { total_supply?: BigNumber } | undefined,
    { failedReads = [], shadowCompare = false } = {},
  ) => {
    tokenService.getToken.mockResolvedValue(stored && storedToken(stored));
    tokenService.syncTokenPrice.mockResolvedValue(
      live && { data: live, failedReads },
    );
    await processor.process({ data: { saleAddress, shadowCompare } } as any);
  };

  beforeEach(() => {
    holdersQueue = { add: jest.fn().mockResolvedValue(undefined) };
    tokenService = {
      getToken: jest.fn(),
      syncTokenPrice: jest.fn(),
      hasStoredHolders: jest.fn().mockResolvedValue(false),
    };
    tokenRefreshState = {
      markVersion: jest.fn().mockResolvedValue(null),
      clearMark: jest.fn().mockResolvedValue(true),
      recordShadowHit: jest.fn().mockResolvedValue(undefined),
    };
    processor = new PullTokenInfoQueue(
      holdersQueue as any,
      tokenService as any,
      tokenRefreshState as any,
    );
    errorLog = jest
      .spyOn((processor as any).logger, 'error')
      .mockImplementation(() => undefined);
    warnLog = jest
      .spyOn((processor as any).logger, 'warn')
      .mockImplementation(() => undefined);
  });

  const expectNoShadowHit = ({ otherErrors = false } = {}) => {
    expect(tokenRefreshState.recordShadowHit).not.toHaveBeenCalled();
    expect(warnLog).not.toHaveBeenCalled();
    if (otherErrors) {
      expect(errorLog).not.toHaveBeenCalledWith(
        expect.stringContaining('TokenRefreshShadow'),
      );
    } else {
      expect(errorLog).not.toHaveBeenCalled();
    }
  };

  it('skips the holders sync for a token with no supply and no holders', async () => {
    await run(
      { total_supply: '0', holders_count: 0 },
      { total_supply: new BigNumber(0) },
    );

    expect(tokenService.syncTokenPrice).toHaveBeenCalled();
    expect(tokenService.hasStoredHolders).toHaveBeenCalledWith(
      expect.objectContaining({ sale_address: saleAddress }),
    );
    expect(holdersQueue.add).not.toHaveBeenCalled();
  });

  it('queues the holders sync to prune rows a token with no supply still stores', async () => {
    tokenService.hasStoredHolders.mockResolvedValue(true);

    await run(
      { total_supply: '0', holders_count: 0 },
      { total_supply: new BigNumber(0) },
    );

    expect(holdersQueue.add).toHaveBeenCalledWith(
      { saleAddress },
      expect.objectContaining({ jobId: `syncTokenHolders-${saleAddress}` }),
    );
  });

  it.each([
    [
      'the live supply is positive',
      { total_supply: '0', holders_count: 0 },
      { total_supply: new BigNumber(5) },
    ],
    [
      'only the live read says zero (a failed read also returns 0)',
      { total_supply: '5', holders_count: 0 },
      { total_supply: new BigNumber(0) },
    ],
    [
      'stored holders must be pruned',
      { total_supply: '0', holders_count: 2 },
      { total_supply: new BigNumber(0) },
    ],
    [
      'the price sync failed',
      { total_supply: '0', holders_count: 0 },
      undefined,
    ],
    [
      'the price sync read no supply',
      { total_supply: '0', holders_count: 0 },
      {},
    ],
    ['the token is unknown', null, undefined],
  ])('queues the holders sync when %s', async (_case, stored, live) => {
    await run(stored, live);

    expect(holdersQueue.add).toHaveBeenCalledWith(
      { saleAddress },
      expect.objectContaining({ jobId: `syncTokenHolders-${saleAddress}` }),
    );
    // The row lookup is only for tokens that would otherwise be skipped.
    expect(tokenService.hasStoredHolders).not.toHaveBeenCalled();
  });

  describe('refresh marks', () => {
    beforeEach(() => {
      tokenRefreshState.markVersion.mockResolvedValue('41');
    });

    it('hands the mark to the holders sync after a clean read', async () => {
      await run(
        { total_supply: '5', holders_count: 1 },
        { total_supply: new BigNumber(5) },
      );

      expect(tokenRefreshState.markVersion).toHaveBeenCalledWith(saleAddress);
      // Read before the refresh, so a later mark is not the one cleared.
      expect(
        tokenRefreshState.markVersion.mock.invocationCallOrder[0],
      ).toBeLessThan(tokenService.syncTokenPrice.mock.invocationCallOrder[0]);
      expect(holdersQueue.add).toHaveBeenCalledWith(
        { saleAddress, clearMarkVersion: '41' },
        expect.anything(),
      );
      expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
    });

    it.each([
      ['a read failed', { failedReads: ['total_supply'] }],
      ['the contract was not loaded', { failedReads: ['contract'] }],
    ])('keeps the mark when %s', async (_case, options) => {
      await run(
        { total_supply: '5', holders_count: 1 },
        { total_supply: new BigNumber(0) },
        options,
      );

      expect(holdersQueue.add).toHaveBeenCalledWith(
        { saleAddress },
        expect.anything(),
      );
    });

    it('keeps the mark when nothing was stored', async () => {
      await run({ total_supply: '5', holders_count: 1 }, undefined);

      expect(holdersQueue.add).toHaveBeenCalledWith(
        { saleAddress },
        expect.anything(),
      );
    });

    it('clears the mark itself when a clean read skips the holders sync', async () => {
      await run(
        { total_supply: '0', holders_count: 0 },
        { total_supply: new BigNumber(0) },
      );

      expect(tokenRefreshState.clearMark).toHaveBeenCalledWith(
        saleAddress,
        '41',
      );
      expect(holdersQueue.add).not.toHaveBeenCalled();
    });

    // The prune can still keep the rows, so only the sync may clear the mark.
    it('hands the mark to the holders sync that prunes a token with no supply', async () => {
      tokenService.hasStoredHolders.mockResolvedValue(true);

      await run(
        { total_supply: '0', holders_count: 0 },
        { total_supply: new BigNumber(0) },
      );

      expect(holdersQueue.add).toHaveBeenCalledWith(
        { saleAddress, clearMarkVersion: '41' },
        expect.anything(),
      );
      expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
    });

    it('keeps the mark when a failed read skips the holders sync', async () => {
      await run(
        { total_supply: '0', holders_count: 0 },
        { total_supply: new BigNumber(0) },
        { failedReads: ['price'] },
      );

      expect(holdersQueue.add).not.toHaveBeenCalled();
      expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
    });

    describe('when the mark cannot be read', () => {
      beforeEach(() => {
        tokenRefreshState.markVersion.mockRejectedValue(new Error('db down'));
      });

      it('still refreshes the token and syncs its holders, clearing nothing', async () => {
        await run(
          { total_supply: '5', holders_count: 1 },
          { total_supply: new BigNumber(5) },
        );

        expect(tokenService.syncTokenPrice).toHaveBeenCalled();
        expect(holdersQueue.add).toHaveBeenCalledWith(
          { saleAddress },
          expect.anything(),
        );
        expect(errorLog).toHaveBeenCalledWith(
          'PullTokenInfoQueue->mark-version-error:ct_sale',
          expect.any(String),
        );
      });

      it('clears nothing when a clean read skips the holders sync', async () => {
        await run(
          { total_supply: '0', holders_count: 0 },
          { total_supply: new BigNumber(0) },
        );

        expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
      });

      it('compares nothing, since the token may be marked', async () => {
        await run(
          { total_supply: '5', holders_count: 1 },
          { total_supply: new BigNumber(9) },
          { shadowCompare: true },
        );

        expectNoShadowHit({ otherErrors: true });
        expect(holdersQueue.add).toHaveBeenCalledWith(
          { saleAddress },
          expect.anything(),
        );
      });
    });
  });

  describe('shadow comparison', () => {
    const stored = { total_supply: '5', holders_count: 1 };

    it('logs a chain change on a token nothing marked, and keeps it for the next scan', async () => {
      await run(
        stored,
        { total_supply: new BigNumber(9) },
        { shadowCompare: true },
      );

      expect(warnLog).toHaveBeenCalledWith(
        'TokenRefreshShadow: unmarked token changed ct_sale: total_supply: 5 -> 9',
      );
      expect(tokenRefreshState.recordShadowHit).toHaveBeenCalledWith(
        saleAddress,
      );
      expect(errorLog).not.toHaveBeenCalled();
      expect(holdersQueue.add).toHaveBeenCalledWith(
        { saleAddress, shadowCompare: true },
        expect.anything(),
      );
    });

    // Nothing would check an unrecorded hit, so it must fail the gate itself.
    it('logs a hit it cannot keep at error, and still syncs the holders', async () => {
      tokenRefreshState.recordShadowHit.mockRejectedValue(new Error('db down'));

      await run(
        stored,
        { total_supply: new BigNumber(9) },
        { shadowCompare: true },
      );

      expect(errorLog).toHaveBeenCalledWith(
        'TokenRefreshShadow: unmarked token changed ct_sale: total_supply: 5 -> 9 (not recorded: db down)',
      );
      expect(warnLog).not.toHaveBeenCalled();
      expect(holdersQueue.add).toHaveBeenCalledWith(
        { saleAddress, shadowCompare: true },
        expect.anything(),
      );
    });

    it('logs nothing when the read changes nothing', async () => {
      await run(
        stored,
        { total_supply: new BigNumber(5) },
        { shadowCompare: true },
      );

      expectNoShadowHit();
    });

    it('leaves a marked token out, holders included', async () => {
      tokenRefreshState.markVersion.mockResolvedValue('41');

      await run(
        stored,
        { total_supply: new BigNumber(9) },
        { shadowCompare: true },
      );

      expectNoShadowHit();
      expect(holdersQueue.add).toHaveBeenCalledWith(
        { saleAddress, clearMarkVersion: '41' },
        expect.anything(),
      );
    });

    it('leaves out a read that failed, since that marks the token', async () => {
      await run(
        stored,
        { total_supply: new BigNumber(0) },
        { shadowCompare: true, failedReads: ['total_supply'] },
      );

      expectNoShadowHit();
      expect(holdersQueue.add).toHaveBeenCalledWith(
        { saleAddress },
        expect.anything(),
      );
    });

    it('compares nothing outside a shadow sweep', async () => {
      await run(stored, { total_supply: new BigNumber(9) });

      expectNoShadowHit();
    });
  });
});
