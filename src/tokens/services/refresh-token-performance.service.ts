import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  REFRESH_ALL_TOKEN_PERFORMANCE_SQL,
  REFRESH_RECENT_TOKEN_PERFORMANCE_SQL,
} from '../utils/token-performance-sql.util';

// Stable key shared by every instance; distinct from the other 1-arg keys (…746–…748).
export const REFRESH_TOKEN_PERFORMANCE_LOCK_KEY = 4019283749;

// How long a trade written, repaired or removed with a date before the longest
// window can stay out of the stats: only a full refresh reads those.
// Under an hour, so cron jitter can't push the hourly run to the next tick.
export const FULL_REFRESH_INTERVAL_MS = 59 * 60 * 1000;

export interface TokenPerformanceRefreshResult {
  changed: number;
  removed: number;
}

@Injectable()
export class RefreshTokenPerformanceService {
  private readonly logger = new Logger(RefreshTokenPerformanceService.name);
  // Starts at 0, so a restart (which may have run a migration) refreshes fully.
  private lastFullRefreshAt = 0;

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {}

  /** Returns null when another refresh holds the lock. */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async refreshPerformance(): Promise<TokenPerformanceRefreshResult | null> {
    try {
      const startTime = Date.now();
      const isFull =
        startTime - this.lastFullRefreshAt >= FULL_REFRESH_INTERVAL_MS;
      const sql = isFull
        ? REFRESH_ALL_TOKEN_PERFORMANCE_SQL
        : REFRESH_RECENT_TOKEN_PERFORMANCE_SQL;
      const result = await this.dataSource.transaction(async (manager) => {
        const [{ locked }] = await manager.query(
          'SELECT pg_try_advisory_xact_lock($1) AS locked',
          [REFRESH_TOKEN_PERFORMANCE_LOCK_KEY],
        );
        if (!locked) {
          return null;
        }
        // This refresh expands many JSON/subquery expressions. LLVM planning
        // overhead can exhaust a small database's memory; keep the setting
        // transaction-local so other workloads retain their configured policy.
        await manager.query('SET LOCAL jit = off');
        const [{ count: removed }] = await manager.query(sql.deleteStale);
        const [{ count: changed }] = await manager.query(sql.upsert);
        return { changed, removed };
      });

      if (result) {
        if (isFull) {
          this.lastFullRefreshAt = startTime;
        }
        this.logger.log(
          `Refreshed ${isFull ? 'all' : 'recent'} token performance in ${Date.now() - startTime}ms ` +
            `(${result.changed} changed, ${result.removed} removed)`,
        );
      }
      return result;
    } catch (error) {
      this.logger.error(
        'Failed to refresh token performance',
        error instanceof Error ? error.stack : String(error),
      );
      return null;
    }
  }
}
