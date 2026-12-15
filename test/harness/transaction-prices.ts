import BigNumber from 'bignumber.js';
import { DataSource } from 'typeorm';
import { TransactionPriceColumns1718900000048 } from '@/migrations/1718900000048-TransactionPriceColumns';

/**
 * `synchronize` creates the price columns but not the trigger that fills them
 * from the json, nor the SQL functions readers call.
 */
export async function installTransactionPriceColumns(
  dataSource: DataSource,
): Promise<void> {
  const runner = dataSource.createQueryRunner();
  try {
    await new TransactionPriceColumns1718900000048().up(runner);
  } finally {
    await runner.release();
  }
}

// Shaped like a coin_prices snapshot: JS numbers, as CoinGecko returns them.
export const TEST_RATES: Record<string, number> = {
  usd: 0.00344456,
  eur: 0.0031732,
  aud: 0.00520112,
  brl: 0.01929424,
  cad: 0.00493004,
  chf: 0.00293214,
  gbp: 0.00265652,
  xau: 9.82e-7,
};

/** A price object's json exactly as AePricingService#getPriceData writes it. */
export function priceJson(
  ae: string,
  rates: Record<string, number> | null = TEST_RATES,
): string {
  const value = new BigNumber(ae);
  const price: Record<string, BigNumber | null> = { ae: value };
  for (const code of Object.keys(TEST_RATES)) {
    price[code] = rates ? value.multipliedBy(rates[code]) : null;
  }
  return JSON.stringify(price);
}
