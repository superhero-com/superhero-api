import { MigrationInterface, QueryRunner } from 'typeorm';

// Fixed here, as in migration 1718900000048: a migration must not change when
// app config does.
const PRICE_COLUMNS = [
  'amount',
  'unit_price',
  'previous_buy_price',
  'buy_price',
  'market_cap',
] as const;
const RATE_CODES = ['usd', 'eur', 'aud', 'brl', 'cad', 'chf', 'gbp', 'xau'];
const REQUIRED_COLUMNS = ['amount', 'unit_price', 'buy_price'];

const createTriggerSql = (when = '') => `
  CREATE TRIGGER "transactions_sync_price_columns"
  BEFORE INSERT OR UPDATE OF ${PRICE_COLUMNS.map((c) => `"${c}"`).join(', ')}
  ON "transactions" FOR EACH ROW ${when}
  EXECUTE FUNCTION transactions_sync_price_columns()`;

const DROP_TRIGGER_SQL = `DROP TRIGGER IF EXISTS "transactions_sync_price_columns" ON "transactions"`;

/**
 * Lets trades be stored without the price json: the app now writes the numeric
 * columns itself. The json columns and the trigger stay for one release, so the
 * previous version, which writes only the json, still works after a rollback.
 */
export class TransactionPriceJsonOptional1798012800000 implements MigrationInterface {
  name = 'TransactionPriceJsonOptional1798012800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transactions" ${REQUIRED_COLUMNS.map(
        (column) => `ALTER COLUMN "${column}" DROP NOT NULL`,
      ).join(', ')}`,
    );
    // Without json the trigger would overwrite the app's numbers with null.
    await queryRunner.query(DROP_TRIGGER_SQL);
    await queryRunner.query(
      createTriggerSql(
        `WHEN (${PRICE_COLUMNS.map((c) => `NEW."${c}" IS NOT NULL`).join(' OR ')})`,
      ),
    );
  }

  /** Rebuilds the json of trades stored without it. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    // Dropped first: it would recompute the numbers from the rebuilt json.
    await queryRunner.query(DROP_TRIGGER_SQL);
    await queryRunner.query(
      `UPDATE "transactions" SET ${PRICE_COLUMNS.map(
        (column) =>
          `"${column}" = transaction_price_json("${column}_ae", ${RATE_CODES.map(
            (code) => `"rate_${code}"`,
          ).join(', ')})`,
      ).join(', ')} WHERE "amount" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ${REQUIRED_COLUMNS.map(
        (column) => `ALTER COLUMN "${column}" SET NOT NULL`,
      ).join(', ')}`,
    );
    await queryRunner.query(createTriggerSql());
  }
}
