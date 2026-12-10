import { BadRequestException } from '@nestjs/common';

/**
 * Pagination guards shared across paginated endpoints.
 *
 * `ParseIntPipe` only validates integer-ness — it does not bound the value, so
 * a client could request `?limit=100000000` and force a full-table scan and
 * serialization of a large, hot table. The clamp helpers run at the service
 * layer so internal callers are covered too; `assertPagination` rejects in the
 * controller instead.
 */
export const DEFAULT_PAGE_LIMIT = 100;
export const MAX_PAGE_LIMIT = 100;

/**
 * Clamp a requested page size to `[1, max]`, falling back to `fallback` for
 * missing/non-numeric input.
 */
export function clampLimit(
  limit: unknown,
  max: number = MAX_PAGE_LIMIT,
  fallback: number = DEFAULT_PAGE_LIMIT,
): number {
  const n = Number(limit);
  if (!Number.isFinite(n)) {
    return Math.min(fallback, max);
  }
  return Math.min(Math.max(Math.floor(n), 1), max);
}

/**
 * 400 for a page below 1 or a limit outside `[1, max]`. Outside `/api/dex` the
 * documented contract is to reject rather than clamp, so a client paging with
 * its own limit never silently gets a different window.
 */
export function assertPagination(
  page: number,
  limit: number,
  max: number = MAX_PAGE_LIMIT,
): void {
  if (page < 1) {
    throw new BadRequestException('Page must be greater than or equal to 1');
  }
  if (limit < 1 || limit > max) {
    throw new BadRequestException(`Limit must be between 1 and ${max}`);
  }
}

/** Clamp a requested page number to `>= 1`. */
export function clampPage(page: unknown): number {
  const n = Number(page);
  if (!Number.isFinite(n)) {
    return 1;
  }
  return Math.max(Math.floor(n), 1);
}

/**
 * Clamp the `page`/`limit` of an nestjs-typeorm-paginate options object.
 * Returns a new object; does not mutate the input.
 */
export function clampPaginationOptions<
  T extends { page?: unknown; limit?: unknown },
>(
  options: T,
  max: number = MAX_PAGE_LIMIT,
): T & { page: number; limit: number } {
  return {
    ...options,
    page: clampPage(options.page),
    limit: clampLimit(options.limit, max),
  };
}
