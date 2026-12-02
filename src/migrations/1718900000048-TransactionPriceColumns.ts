import { MigrationInterface, QueryRunner } from 'typeorm';

// Fixed here rather than read from CURRENCIES: a migration must not change
// when app config does.
const PRICE_COLUMNS = [
  'amount',
  'unit_price',
  'previous_buy_price',
  'buy_price',
  'market_cap',
] as const;
const RATE_CODES = ['usd', 'eur', 'aud', 'brl', 'cad', 'chf', 'gbp', 'xau'];

const CODES_ARRAY = `ARRAY[${RATE_CODES.map((code) => `'${code}'`).join(', ')}]`;

const NUMERIC_COLUMNS = [
  ...PRICE_COLUMNS.map((column) => `${column}_ae`),
  ...RATE_CODES.map((code) => `rate_${code}`),
];

// Same text BigNumber#toJSON gives, so rebuilt price objects match the stored
// json byte for byte (exponent form below 1e-6 and from 1e21). plpgsql, not
// sql: a sql function that can't be inlined is re-planned on every call.
const BIGNUMBER_TEXT_SQL = `
  CREATE OR REPLACE FUNCTION bignumber_text(value numeric) RETURNS text
  LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
  DECLARE
    magnitude numeric := abs(value);
    plain text;
    digits text;
    e int;
  BEGIN
    -- NaN sorts above every number, so it fails the second test.
    IF magnitude >= 0.000001 AND magnitude < 1e21 THEN
      RETURN trim_scale(value)::text;
    END IF;
    IF value = 'NaN' OR magnitude = 'Infinity' THEN
      RETURN value::text;
    END IF;
    IF value = 0 THEN
      RETURN '0';
    END IF;
    plain := trim_scale(magnitude)::text;
    IF magnitude >= 1e21 THEN
      digits := rtrim(replace(plain, '.', ''), '0');
      e := length(split_part(plain, '.', 1)) - 1;
    ELSE
      digits := ltrim(substr(plain, 3), '0');
      e := length(digits) - length(plain) + 1;
    END IF;
    RETURN CASE WHEN value < 0 THEN '-' ELSE '' END
      || left(digits, 1)
      || CASE WHEN length(digits) > 1 THEN '.' || substr(digits, 2) ELSE '' END
      || CASE WHEN e < 0 THEN 'e' ELSE 'e+' END || e;
  END $$`;

// bignumber_text only emits digits, signs, '.', 'e' and NaN/Infinity, so its
// output needs no JSON escaping.
const PRICE_JSON_SQL = `
  CREATE OR REPLACE FUNCTION transaction_price_json(
    ae numeric, ${RATE_CODES.map((code) => `${code} numeric`).join(', ')}
  ) RETURNS json
  LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
  BEGIN
    IF ae IS NULL THEN
      RETURN NULL;
    END IF;
    RETURN ('{"ae":"' || bignumber_text(ae) || '"'
      ${RATE_CODES.map(
        (code) =>
          `|| ',"${code}":' || COALESCE('"' || bignumber_text(ae * ${code}) || '"', 'null')`,
      ).join('\n      ')}
      || '}')::json;
  END $$`;

// Values that don't parse become NULL, so one odd row can't fail the backfill.
// Not STRICT, so the planner can inline it.
const PRICE_NUMERIC_SQL = `
  CREATE OR REPLACE FUNCTION transaction_price_numeric(value text) RETURNS numeric
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE
      WHEN value ~ '^(NaN|-?Infinity|-?([0-9]+\\.?[0-9]*|\\.[0-9]+)([eE][-+]?[0-9]{1,4})?)$'
        THEN value::numeric
    END
  $$`;

// A row priced only in 0 / NaN amounts has no rate to divide back to, but any
// positive rate rebuilds those values, so take the snapshot nearest the trade.
const FALLBACK_RATES_SQL = `
  CREATE OR REPLACE FUNCTION transactions_fallback_rates(traded_at timestamp) RETURNS json
  LANGUAGE plpgsql STABLE AS $$
  DECLARE
    snapshot json;
  BEGIN
    -- Schemas built by synchronize for a few entities have no coin_prices.
    IF to_regclass('coin_prices') IS NULL THEN
      RETURN NULL;
    END IF;
    SELECT c.rates INTO snapshot FROM (
      (SELECT p.rates, p.created_at FROM coin_prices p
        WHERE p.created_at <= traded_at AND p.rates::jsonb ?& ${CODES_ARRAY}
        ORDER BY p.created_at DESC LIMIT 1)
      UNION ALL
      (SELECT p.rates, p.created_at FROM coin_prices p
        WHERE p.created_at > traded_at AND p.rates::jsonb ?& ${CODES_ARRAY}
        ORDER BY p.created_at ASC LIMIT 1)
    ) c
    ORDER BY abs(extract(epoch FROM c.created_at - traded_at))
    LIMIT 1;
    RETURN snapshot;
  END $$`;

const FINITE_NONZERO = (value: string) =>
  `${value} <> 0 AND ${value} NOT IN ('NaN', 'Infinity', '-Infinity')`;
// scale() is NULL for NaN and Infinity, so a non-finite fiat gives no rate.
const RATE_FROM = (fiat: string, ae: string) =>
  `trim_scale(round(${fiat}, scale(${fiat}) + 40) / ${ae})`;
const JSON_ARRAY = `ARRAY[${PRICE_COLUMNS.map((column) => `NEW.${column}`).join(', ')}]`;

// The general case: each currency from the first column that can give it,
// else NaN when the writer had no rate, else the fallback snapshot. Only rows
// the fast path below can't price. x × NaN is NaN for every x, so "NaN" next
// to an amount that isn't NaN means the snapshot lacked that currency (writers
// before 2026-04 multiplied by it anyway).
const SLOW_RATES_SQL = `
  CREATE OR REPLACE FUNCTION transactions_slow_rates(
    prices json[], aes numeric[], traded_at timestamp
  ) RETURNS numeric[]
  LANGUAGE plpgsql STABLE AS $$
  DECLARE
    codes text[] := ${CODES_ARRAY};
    rates numeric[] := '{}';
    fiat text;
    number numeric;
    priced boolean;
    unpriced boolean;
    fallback json;
    fallback_loaded boolean := false;
  BEGIN
    FOR c IN 1..array_length(codes, 1) LOOP
      priced := false;
      unpriced := false;
      FOR i IN 1..array_length(prices, 1) LOOP
        fiat := prices[i] ->> codes[c];
        CONTINUE WHEN fiat IS NULL;
        priced := true;
        number := transaction_price_numeric(fiat);
        IF number = 'NaN' AND aes[i] <> 'NaN' THEN
          unpriced := true;
        END IF;
        IF ${FINITE_NONZERO('aes[i]')} THEN
          rates[c] := ${RATE_FROM('number', 'aes[i]')};
          EXIT WHEN rates[c] IS NOT NULL;
        END IF;
      END LOOP;
      IF rates[c] IS NULL AND unpriced THEN
        rates[c] := 'NaN';
      ELSIF rates[c] IS NULL AND priced THEN
        IF NOT fallback_loaded THEN
          fallback := transactions_fallback_rates(traded_at);
          fallback_loaded := true;
        END IF;
        rates[c] := transaction_price_numeric(fallback ->> codes[c]);
      END IF;
    END LOOP;
    RETURN rates;
  END $$`;

// Every stored fiat value is ae x rate, exactly, so dividing back gives the
// rate exactly; the extra 40 digits of scale keep the division from rounding.
// Straight-line code over one column: this runs for every row of the backfill.
const SYNC_FUNCTION_SQL = `
  CREATE OR REPLACE FUNCTION transactions_sync_price_columns() RETURNS trigger
  LANGUAGE plpgsql AS $$
  DECLARE
    aes numeric[];
    source int;
    source_price jsonb;
    source_ae numeric;
    number numeric;
    rates numeric[];
  BEGIN
    ${PRICE_COLUMNS.map(
      (column) =>
        `NEW.${column}_ae := transaction_price_numeric(NEW.${column} ->> 'ae');`,
    ).join('\n    ')}
    aes := ARRAY[${PRICE_COLUMNS.map((column) => `NEW.${column}_ae`).join(', ')}];
    FOR i IN 1..${PRICE_COLUMNS.length} LOOP
      IF ${FINITE_NONZERO('aes[i]')} THEN
        source := i;
        EXIT;
      END IF;
    END LOOP;
    IF source IS NOT NULL THEN
      source_price := (${JSON_ARRAY})[source]::jsonb;
      source_ae := aes[source];
      ${RATE_CODES.map(
        (code) =>
          `number := transaction_price_numeric(source_price ->> '${code}');
      NEW.rate_${code} := ${RATE_FROM('number', 'source_ae')};`,
      ).join('\n      ')}
    END IF;
    IF source IS NULL OR ${RATE_CODES.map((code) => `NEW.rate_${code} IS NULL`).join(' OR ')} THEN
      rates := transactions_slow_rates(${JSON_ARRAY}, aes, NEW.created_at);
      ${RATE_CODES.map((code, i) => `NEW.rate_${code} := rates[${i + 1}];`).join('\n      ')}
    END IF;
    RETURN NEW;
  END $$`;

/**
 * Each price as its AE amount plus the rates it was priced at, instead of json
 * that repeats those rates five times (~85% of a row). Writers still send the
 * json; a trigger derives the columns from it, which also covers a rollback.
 */
export class TransactionPriceColumns1718900000048 implements MigrationInterface {
  name = 'TransactionPriceColumns1718900000048';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transactions" ${NUMERIC_COLUMNS.map(
        (column) => `ADD COLUMN IF NOT EXISTS "${column}" numeric`,
      ).join(', ')}`,
    );
    for (const sql of [
      BIGNUMBER_TEXT_SQL,
      PRICE_JSON_SQL,
      PRICE_NUMERIC_SQL,
      FALLBACK_RATES_SQL,
      SLOW_RATES_SQL,
      SYNC_FUNCTION_SQL,
    ]) {
      await queryRunner.query(sql);
    }
    await queryRunner.query(
      `DROP TRIGGER IF EXISTS "transactions_sync_price_columns" ON "transactions"`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "transactions_sync_price_columns"
       BEFORE INSERT OR UPDATE OF ${PRICE_COLUMNS.map((c) => `"${c}"`).join(', ')}
       ON "transactions" FOR EACH ROW
       EXECUTE FUNCTION transactions_sync_price_columns()`,
    );
    await this.backfill(queryRunner);
    // Replaces IDX_TRANSACTION_SALE_ADDRESS_PRICE_AE, which stays until the
    // json columns go so a rollback keeps its index.
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_TRANSACTION_SALE_ADDRESS_BUY_PRICE_AE"
       ON "transactions" ("sale_address", "buy_price_ae" DESC, "created_at")
       WHERE "buy_price_ae" IS NOT NULL AND "buy_price_ae" <> 'NaN'`,
    );
  }

  // Assigning the json to itself fires the trigger, so the backfill and live
  // writes share one derivation. A rewrite of every row would also insert into
  // every index, so those are dropped first and rebuilt from their own DDL.
  private async backfill(queryRunner: QueryRunner): Promise<void> {
    const [{ pending }] = await queryRunner.query(
      `SELECT EXISTS (SELECT 1 FROM "transactions" WHERE "amount_ae" IS NULL) AS pending`,
    );
    if (!pending) {
      return;
    }
    const indexes: Array<{ name: string; definition: string }> =
      await queryRunner.query(
        `SELECT i.relname AS name, pg_get_indexdef(i.oid) AS definition
         FROM pg_index x
         JOIN pg_class i ON i.oid = x.indexrelid
         WHERE x.indrelid = '"transactions"'::regclass
           AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = x.indexrelid)`,
      );
    for (const { name } of indexes) {
      await queryRunner.query(`DROP INDEX "${name}"`);
    }
    await queryRunner.query(`SET LOCAL maintenance_work_mem = '256MB'`);
    await queryRunner.query(
      `UPDATE "transactions" SET "amount" = "amount" WHERE "amount_ae" IS NULL`,
    );
    for (const { definition } of indexes) {
      await queryRunner.query(definition);
    }
    // Every row was rewritten and the new columns have no statistics yet.
    await queryRunner.query(`ANALYZE "transactions"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_TRANSACTION_SALE_ADDRESS_BUY_PRICE_AE"`,
    );
    await queryRunner.query(
      `DROP TRIGGER IF EXISTS "transactions_sync_price_columns" ON "transactions"`,
    );
    await queryRunner.query(
      `DROP FUNCTION IF EXISTS transactions_sync_price_columns()`,
    );
    await queryRunner.query(
      `DROP FUNCTION IF EXISTS transactions_slow_rates(json[], numeric[], timestamp)`,
    );
    await queryRunner.query(
      `DROP FUNCTION IF EXISTS transactions_fallback_rates(timestamp)`,
    );
    await queryRunner.query(
      `DROP FUNCTION IF EXISTS transaction_price_numeric(text)`,
    );
    await queryRunner.query(
      `DROP FUNCTION IF EXISTS transaction_price_json(${['ae', ...RATE_CODES].map(() => 'numeric').join(', ')})`,
    );
    await queryRunner.query(`DROP FUNCTION IF EXISTS bignumber_text(numeric)`);
    await queryRunner.query(
      `ALTER TABLE "transactions" ${NUMERIC_COLUMNS.map(
        (column) => `DROP COLUMN IF EXISTS "${column}"`,
      ).join(', ')}`,
    );
  }
}
