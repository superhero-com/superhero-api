import { Injectable } from '@nestjs/common';

/** Debounces recovery requests. Only the database establishes ownership. */
@Injectable()
export class GroupMissingTracker {
  /** sale_address → expiry epoch ms. */
  private readonly missing = new Map<string, number>();

  /** Default suppression window — generous enough for a throttled re-create to land. */
  static readonly DEFAULT_TTL_MS = 10 * 60 * 1000;

  /** Mark a group missing (re-create in flight). Idempotent; refreshes the TTL. */
  markMissing(
    saleAddress: string,
    ttlMs = GroupMissingTracker.DEFAULT_TTL_MS,
  ): void {
    this.missing.set(saleAddress, Date.now() + Math.max(1, ttlMs));
  }

  /** True iff the group is currently flagged missing (and not expired). */
  isMissing(saleAddress: string): boolean {
    const expiry = this.missing.get(saleAddress);
    if (expiry === undefined) {
      return false;
    }
    if (expiry <= Date.now()) {
      this.missing.delete(saleAddress);
      return false;
    }
    return true;
  }

  /** Clear the flag — the group was confirmed re-created (resume member adds). */
  clear(saleAddress: string): void {
    this.missing.delete(saleAddress);
  }

  /** Count of currently-suppressed groups (observability / tests). */
  get size(): number {
    return this.missing.size;
  }
}
