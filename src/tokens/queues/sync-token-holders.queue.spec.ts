import { Logger } from '@nestjs/common';
import { recordSyncTokenHoldersDuration } from '@/utils/stabilization-metrics';
import { SyncTokenHoldersQueue } from './sync-token-holders.queue';
import { RetryableTokenHoldersSyncError } from '../tokens.service';

jest.mock('@/utils/stabilization-metrics', () => ({
  recordSyncTokenHoldersDuration: jest.fn(),
}));

function deferredSync() {
  let finish: (stored: unknown) => void;
  const promise = new Promise((resolve) => {
    finish = resolve;
  });
  return { promise, finish };
}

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
    mark: jest.Mock;
    holdersSnapshot: jest.Mock;
    recordShadowHit: jest.Mock;
  };
  let queue: SyncTokenHoldersQueue;
  const { SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS } = process.env;

  /** The timeout is read when the queue is constructed. */
  const createQueue = (jobTimeoutMs = 180_000) => {
    process.env.SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS = String(jobTimeoutMs);
    return new SyncTokenHoldersQueue(
      tokenService as any,
      tokenHoldersLockService as any,
      tokenRefreshState as any,
    );
  };

  beforeAll(() => Logger.overrideLogger(false));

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
      mark: jest.fn().mockResolvedValue(1),
      holdersSnapshot: jest.fn(),
      recordShadowHit: jest.fn().mockResolvedValue(undefined),
    };
    queue = createQueue();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    if (SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS === undefined) {
      delete process.env.SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS;
    } else {
      process.env.SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS =
        SYNC_TOKEN_HOLDERS_JOB_TIMEOUT_MS;
    }
  });

  it('syncs under the token lock and leaves no timer running', async () => {
    tokenService.loadAndSaveTokenHoldersFromMdw.mockResolvedValue(undefined);
    jest.useFakeTimers();

    await queue.process({ data: { saleAddress } } as any);

    expect(jest.getTimerCount()).toBe(0);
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
    const lock = deferredSync();
    tokenHoldersLockService.acquireLock.mockReturnValue(lock.promise);
    const { promise, finish } = deferredSync();
    tokenService.loadAndSaveTokenHoldersFromMdw.mockReturnValue(promise);

    const firstJob = queue.process({ data: { saleAddress } } as any);
    const secondJob = queue.process({
      data: { saleAddress, clearMarkVersion: '42' },
    } as any);

    expect(tokenHoldersLockService.acquireLock).toHaveBeenCalledTimes(1);
    lock.finish('lock-owner');
    finish({ aex9Address: 'ct_aex9', holders: [] });
    await Promise.all([firstJob, secondJob]);

    expect(tokenService.loadAndSaveTokenHoldersFromMdw).toHaveBeenCalledTimes(
      1,
    );
    // The joined sync may have read the chain before the joiner's mark.
    expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
  });

  it('join-inflight path times out so queue recovery can retry', async () => {
    jest.useFakeTimers();
    queue = createQueue(50);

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
  });

  it('clears the owner mark once after a timed-out sync succeeds', async () => {
    jest.useFakeTimers();
    queue = createQueue(10);

    const { promise, finish } = deferredSync();
    tokenService.loadAndSaveTokenHoldersFromMdw.mockReturnValue(promise);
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

    finish({ aex9Address: 'ct_aex9', holders: [] });
    await retryJobPromise;
    expect(tokenHoldersLockService.releaseLock).toHaveBeenCalledTimes(1);
    expect(tokenRefreshState.clearMark.mock.calls).toEqual([
      [saleAddress, '41'],
    ]);
  });

  it('starts a fresh sync once the running one has outlived the lock TTL', async () => {
    jest.useFakeTimers();
    queue = createQueue(10);
    tokenHoldersLockService.lockTtlMs = 30;

    const first = deferredSync();
    const second = deferredSync();
    tokenHoldersLockService.acquireLock
      .mockResolvedValueOnce('old-owner')
      .mockResolvedValueOnce('new-owner');
    tokenService.loadAndSaveTokenHoldersFromMdw
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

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

    first.finish(null);
    await jest.advanceTimersByTimeAsync(0);
    expect(tokenHoldersLockService.releaseLock.mock.calls).toEqual([
      [saleAddress, 'old-owner'],
    ]);

    const joiner = queue.process({ data: { saleAddress } } as any);
    second.finish(null);
    await Promise.all([secondJobPromise, joiner]);
    expect(tokenHoldersLockService.acquireLock).toHaveBeenCalledTimes(2);
    expect(tokenHoldersLockService.releaseLock.mock.calls).toEqual([
      [saleAddress, 'old-owner'],
      [saleAddress, 'new-owner'],
    ]);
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

  it('marks the token if Redis lock acquisition fails', async () => {
    tokenHoldersLockService.acquireLock.mockRejectedValue(
      new Error('Redis unavailable'),
    );

    await expect(
      queue.process({ data: { saleAddress } } as any),
    ).rejects.toThrow('Redis unavailable');

    expect(tokenRefreshState.mark).toHaveBeenCalledWith([saleAddress]);
    expect(tokenHoldersLockService.releaseLock).not.toHaveBeenCalled();
  });

  it('schedules a delayed retry for contract-not-ready sync failures', async () => {
    queue = createQueue(5_000);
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
      {
        jobId: `syncTokenHolders-retry-${saleAddress}`,
        delay: 60_000,
        attempts: 3,
        backoff: { type: 'fixed', delay: 240_000 },
        timeout: 5_000,
        // Bull ignores a new job whose id is still kept, so a finished retry
        // would block every later one.
        removeOnComplete: true,
        removeOnFail: true,
      },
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

  it('fails a retried job that finds the token locked, so Bull tries again', async () => {
    tokenHoldersLockService.acquireLock.mockResolvedValue(null);

    await expect(
      queue.process({
        data: { saleAddress },
        attemptsMade: 1,
        opts: { attempts: 3 },
      } as any),
    ).rejects.toThrow('lock is busy');
  });

  describe('the delayed retry itself', () => {
    const add = jest.fn();
    const retry = (attemptsMade: number) =>
      queue.process({
        id: `syncTokenHolders-retry-${saleAddress}`,
        data: { saleAddress },
        queue: { add },
        attemptsMade,
        opts: { attempts: 3 },
      } as any);

    // Its own id is taken while it runs, so Bull would drop another retry.
    it.each([
      [
        'the contract is still not ready',
        new RetryableTokenHoldersSyncError('contract not ready'),
      ],
      ['the sync breaks', new Error('sync failed')],
    ])(
      'fails when %s, and marks the token on its last attempt',
      async (_label, error) => {
        tokenService.loadAndSaveTokenHoldersFromMdw.mockRejectedValue(error);

        await expect(retry(0)).rejects.toThrow(error.message);
        expect(tokenRefreshState.mark).not.toHaveBeenCalled();

        await expect(retry(2)).rejects.toThrow(error.message);
        expect(tokenRefreshState.mark).toHaveBeenCalledWith([saleAddress]);
        expect(add).not.toHaveBeenCalled();
      },
    );

    it('marks the token when nothing was stored', async () => {
      tokenService.loadAndSaveTokenHoldersFromMdw.mockResolvedValue(null);

      await retry(0);

      expect(tokenRefreshState.mark).toHaveBeenCalledWith([saleAddress]);
    });
  });

  describe('writes skipped by a trade during the read', () => {
    beforeEach(() => {
      tokenService.loadAndSaveTokenHoldersFromMdw.mockResolvedValue('retry');
    });

    it('schedules a delayed retry that keeps the mark', async () => {
      const add = jest.fn().mockResolvedValue(undefined);

      await queue.process({
        data: { saleAddress, clearMarkVersion: '41' },
        queue: { add },
      } as any);

      expect(add).toHaveBeenCalledWith(
        { saleAddress, clearMarkVersion: '41', tradeRetries: 1 },
        expect.objectContaining({
          jobId: `syncTokenHolders-trade-retry-${saleAddress}-1`,
          delay: 30_000,
          attempts: 3,
          backoff: { type: 'fixed', delay: 240_000 },
        }),
      );
      expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
    });

    it('gives each retry its own job id', async () => {
      const add = jest.fn().mockResolvedValue(undefined);

      await queue.process({
        data: { saleAddress, tradeRetries: 2 },
        queue: { add },
      } as any);

      expect(add).toHaveBeenCalledWith(
        { saleAddress, tradeRetries: 3 },
        expect.objectContaining({
          jobId: `syncTokenHolders-trade-retry-${saleAddress}-3`,
        }),
      );
    });

    it('stops after the retry limit', async () => {
      const add = jest.fn();

      await queue.process({
        data: { saleAddress, tradeRetries: 3 },
        queue: { add },
      } as any);

      expect(add).not.toHaveBeenCalled();
      expect(tokenRefreshState.mark).toHaveBeenCalledWith([saleAddress]);
      expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
    });

    it.each([0, 2])(
      'schedules one late retry after the owner timed out with %i joiners',
      async (joinerCount) => {
        jest.useFakeTimers();
        queue = createQueue(10);

        const { promise, finish } = deferredSync();
        tokenService.loadAndSaveTokenHoldersFromMdw.mockReturnValue(promise);
        const ownerAdd = jest.fn().mockResolvedValue(undefined);
        const joinerAdd = jest.fn();
        const data = { saleAddress, clearMarkVersion: '41' };
        const owner = queue.process({ data, queue: { add: ownerAdd } } as any);
        const ownerTimedOut = expect(owner).rejects.toThrow('timeout');
        await jest.advanceTimersByTimeAsync(10);
        await ownerTimedOut;

        const joiners = Array.from({ length: joinerCount }, () =>
          queue.process({ data, queue: { add: joinerAdd } } as any),
        );
        finish('retry');
        await Promise.all(joiners);
        await jest.advanceTimersByTimeAsync(0);

        expect(
          tokenService.loadAndSaveTokenHoldersFromMdw,
        ).toHaveBeenCalledTimes(1);
        expect(ownerAdd).toHaveBeenCalledTimes(1);
        expect(ownerAdd).toHaveBeenCalledWith(
          { ...data, tradeRetries: 1 },
          expect.objectContaining({
            jobId: `syncTokenHolders-trade-retry-${saleAddress}-1`,
            delay: 30_000,
          }),
        );
        expect(joinerAdd).not.toHaveBeenCalled();
        expect(tokenRefreshState.clearMark).not.toHaveBeenCalled();
        expect(tokenHoldersLockService.releaseLock).toHaveBeenCalledTimes(1);
      },
    );

    it('fails a contended recovery job so Bull can retry the same attempt', async () => {
      tokenHoldersLockService.acquireLock.mockResolvedValueOnce(null);
      const add = jest.fn().mockResolvedValue(undefined);
      const job = {
        id: `syncTokenHolders-trade-retry-${saleAddress}-1`,
        data: { saleAddress, tradeRetries: 1 },
        queue: { add },
        attemptsMade: 0,
        opts: { attempts: 3 },
      } as any;

      await expect(queue.process(job)).rejects.toThrow('lock is busy');
      expect(add).not.toHaveBeenCalled();
      expect(
        tokenService.loadAndSaveTokenHoldersFromMdw,
      ).not.toHaveBeenCalled();

      await queue.process({ ...job, attemptsMade: 1 });
      expect(add).toHaveBeenCalledWith(
        { saleAddress, tradeRetries: 2 },
        expect.objectContaining({
          jobId: `syncTokenHolders-trade-retry-${saleAddress}-2`,
        }),
      );
    });

    it('keeps a delayed retry alive when a different local job owns its sync', async () => {
      const { promise, finish } = deferredSync();
      tokenService.loadAndSaveTokenHoldersFromMdw.mockReturnValue(promise);
      const add = jest.fn().mockResolvedValue(undefined);
      const owner = queue.process({
        id: `syncTokenHolders-${saleAddress}`,
        data: { saleAddress },
        queue: { add },
      } as any);
      const retryJob = {
        id: `syncTokenHolders-trade-retry-${saleAddress}-1`,
        data: { saleAddress, tradeRetries: 1 },
        queue: { add },
        attemptsMade: 0,
        opts: { attempts: 3 },
      } as any;

      await expect(queue.process(retryJob)).rejects.toThrow('lock is busy');
      expect(tokenHoldersLockService.acquireLock).toHaveBeenCalledTimes(1);

      finish('retry');
      await owner;
      expect(add).toHaveBeenCalledTimes(1);
      expect(add).toHaveBeenCalledWith(
        { saleAddress, tradeRetries: 1 },
        expect.objectContaining({ jobId: retryJob.id }),
      );
    });

    it('keeps an exhausted contended retry eligible for a refresh', async () => {
      tokenHoldersLockService.acquireLock.mockResolvedValue(null);
      const add = jest.fn();

      await expect(
        queue.process({
          data: { saleAddress, tradeRetries: 1 },
          queue: { add },
          attemptsMade: 2,
          opts: { attempts: 3 },
        } as any),
      ).rejects.toThrow('lock is busy');

      expect(add).not.toHaveBeenCalled();
      expect(tokenRefreshState.mark).toHaveBeenCalledWith([saleAddress]);
    });

    it.each([
      [0, false],
      [2, true],
    ])(
      'marks a recovery left running by a timeout after %i attempts: %s',
      async (attemptsMade, marked) => {
        jest.useFakeTimers();
        queue = createQueue(10);
        tokenService.loadAndSaveTokenHoldersFromMdw.mockReturnValue(
          deferredSync().promise,
        );

        const job = queue.process({
          data: { saleAddress, tradeRetries: 1 },
          queue: { add: jest.fn() },
          attemptsMade,
          opts: { attempts: 3 },
        } as any);
        const timedOut = expect(job).rejects.toThrow('timeout');
        await jest.advanceTimersByTimeAsync(10);
        await timedOut;

        expect(tokenRefreshState.mark).toHaveBeenCalledTimes(marked ? 1 : 0);
      },
    );

    it('marks the token if a late retry cannot be enqueued', async () => {
      jest.useFakeTimers();
      queue = createQueue(10);
      const { promise, finish } = deferredSync();
      tokenService.loadAndSaveTokenHoldersFromMdw.mockReturnValue(promise);
      const add = jest.fn().mockRejectedValue(new Error('Redis unavailable'));

      const owner = queue.process({
        data: { saleAddress },
        queue: { add },
      } as any);
      const ownerTimedOut = expect(owner).rejects.toThrow('timeout');
      await jest.advanceTimersByTimeAsync(10);
      await ownerTimedOut;
      finish('retry');
      await jest.advanceTimersByTimeAsync(0);

      expect(add).toHaveBeenCalledTimes(1);
      expect(tokenRefreshState.mark).toHaveBeenCalledWith([saleAddress]);
      expect(tokenHoldersLockService.releaseLock).toHaveBeenCalledTimes(1);
    });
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
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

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
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      warnLog = jest
        .spyOn(Logger.prototype, 'warn')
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
