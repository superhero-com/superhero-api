import { recordSyncTokenHoldersDuration } from '@/utils/stabilization-metrics';
import { SyncTokenHoldersQueue } from './sync-token-holders.queue';
import { RetryableTokenHoldersSyncError } from '../tokens.service';

jest.mock('@/utils/stabilization-metrics', () => ({
  recordSyncTokenHoldersDuration: jest.fn(),
}));

describe('SyncTokenHoldersQueue', () => {
  const saleAddress = 'ct_testAddress' as any;
  let tokenService: { loadAndSaveTokenHoldersFromMdw: jest.Mock };
  let tokenHoldersLockService: {
    acquireLock: jest.Mock;
    releaseLock: jest.Mock;
    lockTtlMs: number;
  };
  let tokenRefreshState: {
    clearMark: jest.Mock;
    holdersSnapshot: jest.Mock;
    recordShadowHit: jest.Mock;
  };
  let queue: SyncTokenHoldersQueue;

  beforeEach(() => {
    jest.clearAllMocks();
    tokenService = {
      loadAndSaveTokenHoldersFromMdw: jest.fn(),
    };
    tokenHoldersLockService = {
      acquireLock: jest.fn().mockResolvedValue('lock-owner'),
      releaseLock: jest.fn().mockResolvedValue(true),
      lockTtlMs: 240_000,
    };
    tokenRefreshState = {
      clearMark: jest.fn().mockResolvedValue(true),
      holdersSnapshot: jest.fn(),
      recordShadowHit: jest.fn().mockResolvedValue(undefined),
    };
    queue = new SyncTokenHoldersQueue(
      tokenService as any,
      tokenHoldersLockService as any,
      tokenRefreshState as any,
    );
  });

  it('clears timeout handle when sync completes quickly', async () => {
    tokenService.loadAndSaveTokenHoldersFromMdw.mockResolvedValue(undefined);
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');

    await queue.process({ data: { saleAddress } } as any);

    expect(clearTimeoutSpy).toHaveBeenCalled();
    expect(recordSyncTokenHoldersDuration).toHaveBeenCalledTimes(1);
    expect(tokenHoldersLockService.acquireLock).toHaveBeenCalledWith(
      saleAddress,
    );
    expect(tokenHoldersLockService.releaseLock).toHaveBeenCalledWith(
      saleAddress,
      'lock-owner',
    );
  });

  it('skips processing when distributed lock is not acquired', async () => {
    tokenHoldersLockService.acquireLock.mockResolvedValue(null);

    await queue.process({
      data: { saleAddress, clearMarkVersion: '41' },
    } as any);

    expect(tokenService.loadAndSaveTokenHoldersFromMdw).not.toHaveBeenCalled();
    expect(tokenHoldersLockService.releaseLock).not.toHaveBeenCalled();
    // The sync holding the lock may have read the chain before this mark.
    expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
  });

  it('joins in-flight sync for the same token and avoids overlap', async () => {
    let resolveFirst: (stored: unknown) => void = () => undefined;
    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });

    tokenService.loadAndSaveTokenHoldersFromMdw.mockReturnValue(firstPromise);

    const firstJob = queue.process({ data: { saleAddress } } as any);
    await Promise.resolve();
    const secondJob = queue.process({
      data: { saleAddress, clearMarkVersion: '42' },
    } as any);
    await Promise.resolve();

    expect(tokenService.loadAndSaveTokenHoldersFromMdw).toHaveBeenCalledTimes(
      1,
    );

    resolveFirst({ aex9Address: 'ct_aex9', holders: [] });
    await Promise.all([firstJob, secondJob]);

    expect(tokenService.loadAndSaveTokenHoldersFromMdw).toHaveBeenCalledTimes(
      1,
    );
    // The joined sync may have read the chain before the joiner's mark.
    expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
  });

  it('join-inflight path times out so queue recovery can retry', async () => {
    jest.useFakeTimers();
    (queue as any).jobTimeoutMs = 50;

    const neverResolving = new Promise<void>(() => {});
    tokenService.loadAndSaveTokenHoldersFromMdw.mockReturnValue(neverResolving);

    const firstJobPromise = queue
      .process({ data: { saleAddress, clearMarkVersion: '41' } } as any)
      .catch(() => {});
    await jest.advanceTimersByTimeAsync(5);

    const joiningJobPromise = queue
      .process({ data: { saleAddress, clearMarkVersion: '41' } } as any)
      .catch((e: Error) => e);

    await jest.advanceTimersByTimeAsync(50);
    const [, joinResult] = await Promise.all([
      firstJobPromise,
      joiningJobPromise,
    ]);
    expect(joinResult).toBeInstanceOf(Error);
    expect((joinResult as Error).message).toMatch(/timeout/);
    expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();

    jest.useRealTimers();
  });

  it('after main sync times out, the retry joins the still-running sync and the lock stays held', async () => {
    jest.useFakeTimers();
    (queue as any).jobTimeoutMs = 10;

    let resolveFirst: (stored: unknown) => void = () => undefined;
    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    tokenService.loadAndSaveTokenHoldersFromMdw.mockReturnValue(firstPromise);
    const data = { saleAddress, clearMarkVersion: '41' };

    const firstJobPromise = queue
      .process({ data } as any)
      .catch((error) => error);
    await jest.advanceTimersByTimeAsync(20);
    expect(await firstJobPromise).toBeInstanceOf(Error);
    expect(tokenHoldersLockService.releaseLock).not.toHaveBeenCalled();

    const retryJobPromise = queue.process({ data } as any);
    await jest.advanceTimersByTimeAsync(1);
    expect(tokenService.loadAndSaveTokenHoldersFromMdw).toHaveBeenCalledTimes(
      1,
    );
    expect(tokenHoldersLockService.acquireLock).toHaveBeenCalledTimes(1);

    resolveFirst({ aex9Address: 'ct_aex9', holders: [] });
    await retryJobPromise;
    expect(tokenHoldersLockService.releaseLock).toHaveBeenCalledTimes(1);
    expect((queue as any).inFlightSyncs.size).toBe(0);
    // Neither job saw the store complete as its own; the next day re-reads.
    expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();

    jest.useRealTimers();
  });

  it('starts a fresh sync once the running one has outlived the lock TTL', async () => {
    jest.useFakeTimers();
    (queue as any).jobTimeoutMs = 10;
    tokenHoldersLockService.lockTtlMs = 30;

    let resolveSecond: () => void = () => undefined;
    tokenService.loadAndSaveTokenHoldersFromMdw
      .mockReturnValueOnce(new Promise<void>(() => {}))
      .mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveSecond = resolve;
        }),
      );

    const firstJobPromise = queue
      .process({ data: { saleAddress } } as any)
      .catch((error) => error);
    await jest.advanceTimersByTimeAsync(40);
    expect(await firstJobPromise).toBeInstanceOf(Error);

    const secondJobPromise = queue.process({ data: { saleAddress } } as any);
    await jest.advanceTimersByTimeAsync(1);
    expect(tokenService.loadAndSaveTokenHoldersFromMdw).toHaveBeenCalledTimes(
      2,
    );

    resolveSecond();
    await secondJobPromise;

    jest.useRealTimers();
  });

  it('releases distributed lock when sync throws', async () => {
    tokenService.loadAndSaveTokenHoldersFromMdw.mockRejectedValue(
      new Error('sync failed'),
    );

    await expect(
      queue.process({ data: { saleAddress } } as any),
    ).rejects.toThrow('sync failed');

    expect(tokenHoldersLockService.releaseLock).toHaveBeenCalledWith(
      saleAddress,
      'lock-owner',
    );
  });

  it('schedules a delayed retry for contract-not-ready sync failures', async () => {
    const add = jest.fn().mockResolvedValue(undefined);
    tokenService.loadAndSaveTokenHoldersFromMdw.mockRejectedValue(
      new RetryableTokenHoldersSyncError('contract not ready', 60_000),
    );

    await queue.process({
      data: { saleAddress },
      queue: { add },
    } as any);

    expect(add).toHaveBeenCalledWith(
      { saleAddress },
      expect.objectContaining({
        jobId: `syncTokenHolders-retry-${saleAddress}`,
        delay: 60_000,
        attempts: 1,
      }),
    );
    expect(tokenHoldersLockService.releaseLock).toHaveBeenCalledWith(
      saleAddress,
      'lock-owner',
    );
  });

  it('carries the mark and the comparison into the delayed retry', async () => {
    const add = jest.fn().mockResolvedValue(undefined);
    tokenService.loadAndSaveTokenHoldersFromMdw.mockRejectedValue(
      new RetryableTokenHoldersSyncError('contract not ready', 60_000),
    );

    await queue.process({
      data: { saleAddress, clearMarkVersion: '41', shadowCompare: true },
      queue: { add },
    } as any);

    expect(add).toHaveBeenCalledWith(
      { saleAddress, clearMarkVersion: '41', shadowCompare: true },
      expect.anything(),
    );
    expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
  });

  describe('refresh marks', () => {
    it('clears the mark once the holders are stored', async () => {
      tokenService.loadAndSaveTokenHoldersFromMdw.mockResolvedValue({
        aex9Address: 'ct_aex9',
        holders: [],
      });

      await queue.process({
        data: { saleAddress, clearMarkVersion: '41' },
      } as any);

      expect(tokenRefreshState.clearMark).toHaveBeenCalledWith(
        saleAddress,
        '41',
      );
    });

    it('keeps the mark when the sync skipped its write', async () => {
      tokenService.loadAndSaveTokenHoldersFromMdw.mockResolvedValue(null);

      await queue.process({
        data: { saleAddress, clearMarkVersion: '41' },
      } as any);

      expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
    });

    it('keeps the mark when the sync throws', async () => {
      tokenService.loadAndSaveTokenHoldersFromMdw.mockRejectedValue(
        new Error('sync failed'),
      );

      await expect(
        queue.process({
          data: { saleAddress, clearMarkVersion: '41' },
        } as any),
      ).rejects.toThrow('sync failed');

      expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
    });

    it('keeps the job successful when clearing the mark fails', async () => {
      tokenService.loadAndSaveTokenHoldersFromMdw.mockResolvedValue({
        aex9Address: 'ct_aex9',
        holders: [],
      });
      tokenRefreshState.clearMark.mockRejectedValue(new Error('db down'));
      jest
        .spyOn((queue as any).logger, 'error')
        .mockImplementation(() => undefined);

      await expect(
        queue.process({
          data: { saleAddress, clearMarkVersion: '41' },
        } as any),
      ).resolves.toBeUndefined();
    });
  });

  describe('shadow comparison', () => {
    let errorLog: jest.SpyInstance;
    let warnLog: jest.SpyInstance;
    const changedHolders = () =>
      tokenRefreshState.holdersSnapshot
        .mockResolvedValueOnce({ holders_count: 2, digest: 'a' })
        .mockResolvedValueOnce({ holders_count: 3, digest: 'b' });
    const alarm =
      'TokenRefreshShadow: unmarked token changed ct_testAddress: holders_count: 2 -> 3, holder balances';

    beforeEach(() => {
      errorLog = jest
        .spyOn((queue as any).logger, 'error')
        .mockImplementation(() => undefined);
      warnLog = jest
        .spyOn((queue as any).logger, 'warn')
        .mockImplementation(() => undefined);
      tokenService.loadAndSaveTokenHoldersFromMdw.mockResolvedValue({
        aex9Address: 'ct_aex9',
        holders: [],
      });
    });

    it('logs holders the sync changed on a token nothing marked, and keeps it for the next scan', async () => {
      changedHolders();

      await queue.process({
        data: { saleAddress, shadowCompare: true },
      } as any);

      expect(
        tokenRefreshState.holdersSnapshot.mock.invocationCallOrder[0],
      ).toBeLessThan(
        tokenService.loadAndSaveTokenHoldersFromMdw.mock.invocationCallOrder[0],
      );
      expect(warnLog).toHaveBeenCalledWith(alarm);
      expect(tokenRefreshState.recordShadowHit).toHaveBeenCalledWith(
        saleAddress,
      );
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('logs a hit it cannot keep at error, and the job still succeeds', async () => {
      changedHolders();
      tokenRefreshState.recordShadowHit.mockRejectedValue(new Error('db down'));

      await expect(
        queue.process({ data: { saleAddress, shadowCompare: true } } as any),
      ).resolves.toBeUndefined();

      expect(errorLog).toHaveBeenCalledWith(`${alarm} (not recorded: db down)`);
      expect(warnLog).not.toHaveBeenCalled();
    });

    it('logs nothing when the holders are unchanged', async () => {
      tokenRefreshState.holdersSnapshot.mockResolvedValue({
        holders_count: 2,
        digest: 'a',
      });

      await queue.process({
        data: { saleAddress, shadowCompare: true },
      } as any);

      expect(tokenRefreshState.recordShadowHit).not.toHaveBeenCalled();
      expect(warnLog).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('still syncs the holders when the stored ones cannot be read, comparing nothing', async () => {
      tokenRefreshState.holdersSnapshot.mockRejectedValueOnce(
        new Error('db down'),
      );

      await expect(
        queue.process({ data: { saleAddress, shadowCompare: true } } as any),
      ).resolves.toBeUndefined();

      expect(tokenService.loadAndSaveTokenHoldersFromMdw).toHaveBeenCalledWith(
        saleAddress,
      );
      expect(tokenRefreshState.holdersSnapshot).toHaveBeenCalledTimes(1);
      expect(tokenRefreshState.recordShadowHit).not.toHaveBeenCalled();
      expect(warnLog).not.toHaveBeenCalled();
      expect(errorLog.mock.calls).toEqual([
        [
          'SyncTokenHoldersQueue->holders-snapshot-error:ct_testAddress',
          expect.stringContaining('db down'),
        ],
      ]);
    });

    it('takes no snapshot outside a shadow sweep', async () => {
      await queue.process({ data: { saleAddress } } as any);

      expect(tokenRefreshState.holdersSnapshot).not.toHaveBeenCalled();
    });
  });
});
