-- Compares every json price object on `transactions` with the one rebuilt from
-- the numeric columns (migration 1718900000048). Read-only; run via psql before
-- the json columns are dropped.
--
--   same          the same json
--   reformatted   the same prices: another notation (0.00000012 / 1.2e-7), or a
--                 missing price left out, null or "NaN"
--   numbers_only  a trade stored without json (migration 1798012800000)
--   differs       another price, or a price stored nowhere; must be 0 before the
--                 json columns are dropped, apart from trades re-processed after
--                 migration 1798012800000: they keep their old json beside the
--                 new, correct numbers

BEGIN TRANSACTION READ ONLY;

WITH cells AS (
  SELECT t.tx_hash, t.created_at, c.name, c.stored::jsonb AS stored, c.rebuilt::jsonb AS rebuilt,
    t.amount IS NULL AS numbers_only
  FROM transactions t
  CROSS JOIN LATERAL (VALUES
    ('amount', t.amount, transaction_price_json(t.amount_ae, t.rate_usd, t.rate_eur, t.rate_aud, t.rate_brl, t.rate_cad, t.rate_chf, t.rate_gbp, t.rate_xau)),
    ('unit_price', t.unit_price, transaction_price_json(t.unit_price_ae, t.rate_usd, t.rate_eur, t.rate_aud, t.rate_brl, t.rate_cad, t.rate_chf, t.rate_gbp, t.rate_xau)),
    ('previous_buy_price', t.previous_buy_price, transaction_price_json(t.previous_buy_price_ae, t.rate_usd, t.rate_eur, t.rate_aud, t.rate_brl, t.rate_cad, t.rate_chf, t.rate_gbp, t.rate_xau)),
    ('buy_price', t.buy_price, transaction_price_json(t.buy_price_ae, t.rate_usd, t.rate_eur, t.rate_aud, t.rate_brl, t.rate_cad, t.rate_chf, t.rate_gbp, t.rate_xau)),
    ('market_cap', t.market_cap, transaction_price_json(t.market_cap_ae, t.rate_usd, t.rate_eur, t.rate_aud, t.rate_brl, t.rate_cad, t.rate_chf, t.rate_gbp, t.rate_xau))
  ) AS c(name, stored, rebuilt)
),
outcomes AS (
  SELECT name, tx_hash, created_at,
    CASE
      WHEN numbers_only AND stored IS NULL THEN
        CASE WHEN rebuilt IS NULL THEN 'differs' ELSE 'numbers_only' END
      WHEN stored IS NOT DISTINCT FROM rebuilt THEN 'same'
      WHEN stored IS NULL OR rebuilt IS NULL THEN 'differs'
      WHEN EXISTS (
        SELECT 1
        FROM jsonb_object_keys(stored || rebuilt) AS code
        CROSS JOIN LATERAL (SELECT
          NULLIF(stored ->> code, 'NaN') AS old,
          NULLIF(rebuilt ->> code, 'NaN') AS new
        ) price
        WHERE old IS DISTINCT FROM new
          -- Text that isn't a number has no numeric to compare.
          AND (transaction_price_numeric(old) = transaction_price_numeric(new)) IS NOT TRUE
      ) THEN 'differs'
      ELSE 'reformatted'
    END AS outcome
  FROM cells
  -- Keeps the json out of the sort below, which would spill gigabytes to disk.
  OFFSET 0
)
SELECT name AS column_name, outcome, count(*) AS cells,
  (array_agg(tx_hash ORDER BY created_at) FILTER (WHERE outcome = 'differs'))[1:5] AS examples
FROM outcomes
GROUP BY name, outcome
ORDER BY name, outcome;

ROLLBACK;
