import { Logger } from '@nestjs/common';
import {
  REFRESH_ALL_TOKEN_PERFORMANCE_SQL as ALL,
  REFRESH_RECENT_TOKEN_PERFORMANCE_SQL as RECENT,
} from '../utils/token-performance-sql.util';
import {
  FULL_REFRESH_INTERVAL_MS,
  REFRESH_TOKEN_PERFORMANCE_LOCK_KEY,
  RefreshTokenPerformanceService,
} from './refresh-token-performance.service';

function createService(locked: boolean) {
  const lock = jest.fn(() => locked);
  const query = jest.fn<Promise<unknown[]>, [string, unknown[]?]>(
    async (sql) => {
      if (sql.includes('pg_try_advisory_xact_lock')) {
        return [{ locked: lock() }];
      }
      if (sql === 'SET LOCAL jit = off') {
        return [];
      }
      if (sql === ALL.deleteStale || sql === RECENT.deleteStale) {
        return [{ count: 2 }];
      }
      if (sql === ALL.upsert || sql === RECENT.upsert) {
        return [{ count: 5 }];
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  );
  const dataSource = {
    transaction: jest.fn(async (work: (manager: any) => unknown) =>
      work({ query }),
    ),
  };
  return {
    service: new RefreshTokenPerformanceService(dataSource as any),
    query,
    lock,
    /** Which refresh each upsert so far belonged to. */
    scopes: () =>
      query.mock.calls
        .map(([sql]) => sql)
        .filter((sql) => sql === ALL.upsert || sql === RECENT.upsert)
        .map((sql) => (sql === ALL.upsert ? 'all' : 'recent')),
  };
}

describe('RefreshTokenPerformanceService', () => {
  it('removes stale rows and upserts changed ones under the advisory lock', async () => {
    const { service, query } = createService(true);

    await expect(service.refreshPerformance()).resolves.toEqual({
      changed: 5,
      removed: 2,
    });

    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      'SELECT pg_try_advisory_xact_lock($1) AS locked',
      'SET LOCAL jit = off',
      ALL.deleteStale,
      ALL.upsert,
    ]);
    expect(query.mock.calls[0][1]).toEqual([
      REFRESH_TOKEN_PERFORMANCE_LOCK_KEY,
    ]);
  });

  it('skips when another refresh holds the lock', async () => {
    const { service, query } = createService(false);

    await expect(service.refreshPerformance()).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });

  describe('choosing the tokens to refresh', () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: new Date('2026-12-16T12:00:00Z') });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('covers every token on the first run and then once an hour', async () => {
      const { service, query, scopes } = createService(true);

      await service.refreshPerformance();
      jest.advanceTimersByTime(FULL_REFRESH_INTERVAL_MS - 1);
      await service.refreshPerformance();
      expect(query).toHaveBeenLastCalledWith(RECENT.upsert);
      expect(query).toHaveBeenCalledWith(RECENT.deleteStale);
      jest.advanceTimersByTime(1);
      await service.refreshPerformance();
      await service.refreshPerformance();

      expect(scopes()).toEqual(['all', 'recent', 'all', 'recent']);
    });

    it('tries every token again after a run that was locked out or failed', async () => {
      const { service, query, lock, scopes } = createService(true);
      const loggerError = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      lock.mockReturnValueOnce(false);
      await service.refreshPerformance();
      query.mockRejectedValueOnce(new Error('db unavailable'));
      await service.refreshPerformance();
      expect(scopes()).toEqual([]);
      await service.refreshPerformance();
      await service.refreshPerformance();

      expect(scopes()).toEqual(['all', 'recent']);
      loggerError.mockRestore();
    });
  });

  it('logs and swallows errors instead of throwing', async () => {
    const dataSource = {
      transaction: jest.fn().mockRejectedValue(new Error('db unavailable')),
    };
    const service = new RefreshTokenPerformanceService(dataSource as any);
    const loggerError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    await expect(service.refreshPerformance()).resolves.toBeNull();
    expect(loggerError).toHaveBeenCalled();
    loggerError.mockRestore();
  });
});
