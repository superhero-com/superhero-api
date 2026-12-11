import { Logger } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import type {
  HoldersSnapshot,
  TokenRefreshStateService,
} from '../services/token-refresh-state.service';

/** Prefix of the shadow-mode log lines; one at error level fails the gate. */
export const TOKEN_REFRESH_SHADOW_LOG = 'TokenRefreshShadow';

/**
 * Logs a change on an unmarked token and keeps it for the next scan to
 * explain. One that can't be kept goes out at error, as nothing checks it.
 */
export async function reportShadowHit(
  state: Pick<TokenRefreshStateService, 'recordShadowHit'>,
  logger: Logger,
  saleAddress: string,
  changes: string[],
): Promise<void> {
  const line = `${TOKEN_REFRESH_SHADOW_LOG}: unmarked token changed ${saleAddress}: ${changes.join(', ')}`;
  try {
    await state.recordShadowHit(saleAddress);
  } catch (error: any) {
    logger.error(`${line} (not recorded: ${error?.message})`);
    return;
  }
  logger.warn(line);
}

const AMOUNT_FIELDS = [
  'total_supply',
  'price',
  'sell_price',
  'market_cap',
  'dao_balance',
] as const;

const TEXT_FIELDS = [
  'address',
  'name',
  'symbol',
  'owner_address',
  'beneficiary_address',
  'bonding_curve_address',
] as const;

const show = (value: unknown): string =>
  BigNumber.isBigNumber(value) ? value.toFixed() : String(value);

/**
 * The chain-derived fields a live read would change, as `field: old -> new`.
 * Fiat fields are left out: they follow the daily rates, not the chain. A
 * field the read did not return is never written, so it is skipped.
 */
export function chainStateChanges(
  storedRow: object,
  liveRow: object,
): string[] {
  const stored = storedRow as Record<string, unknown>;
  const live = liveRow as Record<string, unknown>;
  const changes: string[] = [];
  for (const field of AMOUNT_FIELDS) {
    const next = live[field];
    if (next == null) continue;
    const previous = stored[field];
    if (
      previous != null &&
      new BigNumber(previous as BigNumber.Value).isEqualTo(
        next as BigNumber.Value,
      )
    ) {
      continue;
    }
    changes.push(`${field}: ${show(previous)} -> ${show(next)}`);
  }
  for (const field of TEXT_FIELDS) {
    const next = live[field];
    if (next === undefined || (stored[field] ?? null) === next) continue;
    changes.push(`${field}: ${show(stored[field])} -> ${show(next)}`);
  }
  return changes;
}

export function holdersChanges(
  stored: HoldersSnapshot,
  synced: HoldersSnapshot,
): string[] {
  const changes: string[] = [];
  if (stored.holders_count !== synced.holders_count) {
    changes.push(
      `holders_count: ${stored.holders_count} -> ${synced.holders_count}`,
    );
  }
  if (stored.digest !== synced.digest) {
    changes.push('holder balances');
  }
  return changes;
}
