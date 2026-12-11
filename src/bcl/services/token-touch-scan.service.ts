import {
  MAX_RETRIES_WHEN_REQUEST_FAILED,
  WAIT_TIME_WHEN_REQUEST_FAILED,
} from '@/configs/constants';
import { ACTIVE_NETWORK } from '@/configs/network';
import { TokenRefreshStateService } from '@/tokens/services/token-refresh-state.service';
import { fetchJson, resolveMiddlewareNextUrl } from '@/utils/common';
import { Injectable, Logger } from '@nestjs/common';

// An id is at most 50 base58 characters. Anyone can put longer look-alikes in
// call arguments; they match no token and would only hold memory.
const ADDRESS_PATTERN = /^(?:ak|ct)_[1-9A-HJ-NP-Za-km-z]{1,50}$/;

/**
 * Adds every account and contract id found anywhere in `value`. Call
 * results, event logs and wrapped inner transactions are all searched, so a
 * token named only in an event (a transfer through a router) still counts.
 */
export function collectAddresses(value: unknown, into: Set<string>): void {
  const pending: unknown[] = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string') {
      if (ADDRESS_PATTERN.test(item)) into.add(item);
    } else if (item && typeof item === 'object') {
      for (const child of Object.values(item)) pending.push(child);
    }
  }
}

export interface TouchScanResult {
  complete: boolean;
  pages: number;
  addresses: number;
  marked: number;
}

/**
 * A token's supply, holders, owner and beneficiary change only through a
 * transaction naming its sale, token or DAO contract. The owner and
 * beneficiary addresses are matched too: `dao_balance` is the beneficiary's
 * balance, which a plain spend to it changes.
 */
@Injectable()
export class TokenTouchScanService {
  private readonly logger = new Logger(TokenTouchScanService.name);
  // Bounds memory on a long catch-up, and the size of each mark statement.
  private static readonly FLUSH_AT_ADDRESSES = 50_000;

  constructor(private readonly tokenRefreshState: TokenRefreshStateService) {}

  async middlewareHeight(): Promise<number> {
    const status = await fetchJson(`${ACTIVE_NETWORK.middlewareUrl}/v3/status`);
    const height = status?.mdw_height;
    if (!Number.isSafeInteger(height) || height <= 0) {
      throw new Error(`TokenTouchScan: invalid mdw_height ${height}`);
    }
    return height;
  }

  /**
   * Marks the tokens named in generations `fromHeight`-`toHeight`. `complete`
   * is true only if every page was read and every mark stored; marks from a
   * partial scan are stored all the same.
   */
  async scan(fromHeight: number, toHeight: number): Promise<TouchScanResult> {
    const middlewareUrl = ACTIVE_NETWORK.middlewareUrl;
    const query = new URLSearchParams({
      direction: 'forward',
      limit: '100',
      scope: `gen:${fromHeight}-${toHeight}`,
    });
    let nextUrl: string | null = `${middlewareUrl}/v3/transactions?${query}`;
    const addresses = new Set<string>();
    const result: TouchScanResult = {
      complete: true,
      pages: 0,
      addresses: 0,
      marked: 0,
    };
    // In slices: the size check runs only after a page, and one page can hold
    // any number of ids.
    const flush = async () => {
      const pending = [...addresses];
      const size = TokenTouchScanService.FLUSH_AT_ADDRESSES;
      for (let start = 0; start < pending.length; start += size) {
        const batch = pending.slice(start, start + size);
        result.marked += await this.tokenRefreshState.markTouched(batch);
        result.addresses += batch.length;
        for (const address of batch) addresses.delete(address);
      }
    };

    try {
      while (nextUrl) {
        const page = await this.fetchPage(nextUrl);
        if (!Array.isArray(page?.data)) {
          throw new Error(`no data in ${nextUrl}`);
        }
        collectAddresses(page.data, addresses);
        result.pages++;
        if (addresses.size >= TokenTouchScanService.FLUSH_AT_ADDRESSES) {
          await flush();
        }
        // Throws on a cursor outside the middleware: an unread page.
        nextUrl = resolveMiddlewareNextUrl(page.next, middlewareUrl);
      }
    } catch (error: any) {
      result.complete = false;
      this.logger.error(
        `TokenTouchScan: stopped after ${result.pages} pages of gen:${fromHeight}-${toHeight}: ${error?.message}`,
        error?.stack,
      );
    }

    try {
      await flush();
    } catch (error: any) {
      result.complete = false;
      this.logger.error(
        `TokenTouchScan: failed to mark tokens for gen:${fromHeight}-${toHeight}`,
        error?.stack,
      );
    }
    return result;
  }

  private async fetchPage(url: string): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fetchJson(url);
      } catch (error) {
        if (attempt >= MAX_RETRIES_WHEN_REQUEST_FAILED) {
          throw error;
        }
        await this.wait(WAIT_TIME_WHEN_REQUEST_FAILED);
      }
    }
  }

  protected wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
