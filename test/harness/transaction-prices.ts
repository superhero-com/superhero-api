import BigNumber from 'bignumber.js';
import { DataSource } from 'typeorm';
import { TransactionPriceColumns1718900000048 } from '@/migrations/1718900000048-TransactionPriceColumns';
import { TransactionPriceJsonOptional1798012800000 } from '@/migrations/1798012800000-TransactionPriceJsonOptional';
import {
  PRICE_COLUMNS,
  PriceColumn,
} from '@/transactions/utils/transaction-prices';

/**
 * `synchronize` creates the price columns but not the trigger that fills them
 * from the json specs insert, nor the SQL functions readers call. The json is
 * then dropped, as the app stores none; specs of a writer pass `keepJson`.
 */
export async function installTransactionPriceColumns(
  dataSource: DataSource,
  { keepJson = false } = {},
): Promise<void> {
  const runner = dataSource.createQueryRunner();
  try {
    await new TransactionPriceColumns1718900000048().up(runner);
    await new TransactionPriceJsonOptional1798012800000().up(runner);
    if (!keepJson) {
      await runner.query(
        `CREATE FUNCTION test_drop_price_json() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           ${PRICE_COLUMNS.map((column) => `NEW.${column} := NULL;`).join(' ')}
           RETURN NEW;
         END $$`,
      );
      // Triggers fire in name order: this one after the numbers are derived.
      await runner.query(
        `CREATE TRIGGER "zz_test_drop_price_json" BEFORE INSERT OR UPDATE
         ON "transactions" FOR EACH ROW EXECUTE FUNCTION test_drop_price_json()`,
      );
    }
  } finally {
    await runner.release();
  }
}

export const NO_PRICE_JSON = Object.fromEntries(
  PRICE_COLUMNS.map((column) => [column, null]),
);

/** A trade's json columns as stored; loaded entities never show them. */
export async function storedPriceJson(
  dataSource: DataSource,
  hash: string,
): Promise<Record<PriceColumn, string | null>> {
  const [row] = await dataSource.query(
    `SELECT ${PRICE_COLUMNS.map((c) => `${c}::text AS ${c}`).join(', ')}
     FROM transactions WHERE tx_hash = $1`,
    [hash],
  );
  return row;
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

/** A price object's json, as trades were stored and as responses still are. */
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
