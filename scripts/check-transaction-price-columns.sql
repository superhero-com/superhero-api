-- Compares every json price object on `transactions` with the one rebuilt from
-- the numeric columns (migration 1718900000048). Read-only; run via psql on a
-- restored prod copy after the migration, before release 1 ships (the API
-- serves the rebuilt objects from then on), and again before the json columns
-- are dropped.
--
-- Expect only 'same'. 'differs' is an object the API now returns differently,
-- e.g. a trade priced from two rate snapshots, and needs a look.

BEGIN TRANSACTION READ ONLY;

WITH cells AS (
  SELECT t.tx_hash, t.created_at, c.name, c.stored, c.rebuilt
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
  SELECT *,
    CASE
      WHEN stored::jsonb IS NOT DISTINCT FROM rebuilt::jsonb THEN 'same'
      ELSE 'differs'
    END AS outcome
  FROM cells
)
SELECT name AS column_name, outcome, count(*) AS cells,
  (array_agg(tx_hash ORDER BY created_at) FILTER (WHERE outcome <> 'same'))[1:5] AS examples
FROM outcomes
GROUP BY name, outcome
ORDER BY name, outcome;

ROLLBACK;
