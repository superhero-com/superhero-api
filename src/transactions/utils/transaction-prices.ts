import BigNumber from 'bignumber.js';
import { IPriceDto } from '@/tokens/dto/price.dto';
import { CurrencyRates } from '@/utils/types';

export const PRICE_COLUMNS = [
  'amount',
  'unit_price',
  'previous_buy_price',
  'buy_price',
  'market_cap',
] as const;
export type PriceColumn = (typeof PRICE_COLUMNS)[number];

// The rate_* columns that exist on `transactions` (migration 1718900000048).
export const RATE_CODES = [
  'usd',
  'eur',
  'aud',
  'brl',
  'cad',
  'chf',
  'gbp',
  'xau',
] as const;
export type RateCode = (typeof RATE_CODES)[number];

export const TRANSACTION_PRICE_FIELDS: readonly string[] = [
  ...PRICE_COLUMNS.map((column) => `${column}_ae`),
  ...RATE_CODES.map((code) => `rate_${code}`),
];

export type TradePriceColumns = Record<`${PriceColumn}_ae`, string> &
  Record<`rate_${RateCode}`, string | null>;

/** A trade's prices as `transactions` stores them. */
export function tradePriceColumns(
  prices: Record<PriceColumn, BigNumber>,
  rates: CurrencyRates | null,
): TradePriceColumns {
  return Object.fromEntries([
    ...PRICE_COLUMNS.map((column) => [
      `${column}_ae`,
      prices[column].toFixed(),
    ]),
    ...RATE_CODES.map((code) => [
      `rate_${code}`,
      rates ? new BigNumber(rates[code]).toFixed() : null,
    ]),
  ]) as TradePriceColumns;
}

type NumericText = string | null | undefined;
export type TransactionPriceRow = Partial<Record<string, unknown>>;

// numeric output as an exact decimal: digits x 10^-scale. NaN and Infinity
// don't parse and go through BigNumber.
interface Decimal {
  negative: boolean;
  digits: bigint;
  scale: number;
}
const PLAIN_DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

function parseDecimal(text: string): Decimal | null {
  const match = PLAIN_DECIMAL.exec(text);
  if (!match) {
    return null;
  }
  const [, sign, whole, fraction = ''] = match;
  return {
    negative: sign === '-',
    digits: BigInt(whole + fraction),
    scale: fraction.length,
  };
}

// BigNumber#toJSON's text: exponent form below 1e-6 and from 1e21.
function formatDecimal({ negative, digits, scale }: Decimal): string {
  if (digits === 0n) {
    return negative ? '-0' : '0';
  }
  let text = digits.toString();
  let end = text.length;
  while (text.charCodeAt(end - 1) === 48) {
    end--;
  }
  scale -= text.length - end;
  text = text.slice(0, end);
  const exponent = text.length - 1 - scale;
  let result: string;
  if (exponent <= -7 || exponent >= 21) {
    result =
      text[0] +
      (text.length > 1 ? '.' + text.slice(1) : '') +
      (exponent < 0 ? 'e' : 'e+') +
      exponent;
  } else if (scale <= 0) {
    result = text + '0'.repeat(-scale);
  } else if (text.length > scale) {
    result = text.slice(0, -scale) + '.' + text.slice(-scale);
  } else {
    result = '0.' + '0'.repeat(scale - text.length) + text;
  }
  return negative ? '-' + result : result;
}

type ParsedRates = Record<
  RateCode,
  { text: string; value: Decimal | null } | null
>;

function parseRates(rates: Record<RateCode, NumericText>): ParsedRates {
  return Object.fromEntries(
    RATE_CODES.map((code) => {
      const text = rates[code];
      return [code, text == null ? null : { text, value: parseDecimal(text) }];
    }),
  ) as ParsedRates;
}

function priceFromParsed(
  ae: NumericText,
  rates: ParsedRates,
): IPriceDto | null {
  if (ae == null) {
    return null;
  }
  const aeValue = parseDecimal(ae);
  const price: Record<string, string | null> = {
    ae: aeValue ? formatDecimal(aeValue) : new BigNumber(ae).toJSON(),
  };
  for (const code of RATE_CODES) {
    const rate = rates[code];
    if (!rate) {
      price[code] = null;
    } else if (aeValue && rate.value) {
      // Plain BigInt multiplication: same exact product as BigNumber#times,
      // at a fraction of the cost on 10k-row history loads.
      price[code] = formatDecimal({
        negative: aeValue.negative !== rate.value.negative,
        digits: aeValue.digits * rate.value.digits,
        scale: aeValue.scale + rate.value.scale,
      });
    } else {
      price[code] = new BigNumber(ae).times(rate.text).toJSON();
    }
  }
  return price as unknown as IPriceDto;
}

/**
 * Rebuilds a stored price object. Values are BigNumber#toJSON strings, which
 * is what the json columns held, so responses don't change.
 */
export function buildPriceDto(
  ae: NumericText,
  rates: Record<RateCode, NumericText>,
): IPriceDto | null {
  return priceFromParsed(ae, parseRates(rates));
}

/** Undefined when the row was loaded without its price columns. */
export function buildRowPrices(
  row: TransactionPriceRow,
): Record<PriceColumn, IPriceDto | null> | undefined {
  if (TRANSACTION_PRICE_FIELDS.some((field) => row[field] === undefined)) {
    return undefined;
  }
  const rates = parseRates(
    Object.fromEntries(
      RATE_CODES.map((code) => [code, row[`rate_${code}`] as NumericText]),
    ) as Record<RateCode, NumericText>,
  );
  return Object.fromEntries(
    PRICE_COLUMNS.map((column) => [
      column,
      priceFromParsed(row[`${column}_ae`] as NumericText, rates),
    ]),
  ) as Record<PriceColumn, IPriceDto | null>;
}

/**
 * A `transactions` row in the shape the API has always returned. The prices are
 * added even when the row has no key for them, as once the json is dropped.
 */
export function toTransactionResponseRow<T extends object>(row: T): T {
  const response = Object.fromEntries(
    Object.entries(row).filter(
      ([key]) => !TRANSACTION_PRICE_FIELDS.includes(key),
    ),
  );
  return Object.assign(
    response,
    buildRowPrices(row as TransactionPriceRow),
  ) as unknown as T;
}

/** The price in AE or one fiat currency, as numeric SQL. */
export function priceSql(
  alias: string,
  column: PriceColumn,
  code: 'ae' | RateCode,
): string {
  // A product keeps both scales (0.2 × 0.05 = 0.010); the json never had
  // trailing zeros.
  return code === 'ae'
    ? `${alias}.${column}_ae`
    : `trim_scale(${alias}.${column}_ae * ${alias}.rate_${code})`;
}

/** `priceSql` for a currency bound as a query parameter, e.g. `$3`. */
export function priceInCurrencySql(
  alias: string,
  column: PriceColumn,
  currencyParam: string,
): string {
  return `CASE ${currencyParam} WHEN 'ae' THEN ${priceSql(alias, column, 'ae')} ${RATE_CODES.map(
    (code) => `WHEN '${code}' THEN ${priceSql(alias, column, code)}`,
  ).join(' ')} END`;
}

/** The columns `priceJsonSql` reads, for selecting them through a subquery. */
export function priceColumnsSql(alias: string, column: PriceColumn): string {
  return [
    `${alias}.${column}_ae`,
    ...RATE_CODES.map((code) => `${alias}.rate_${code}`),
  ].join(', ');
}

// The AE market cap of all tokens at $1. One index probe per token: DISTINCT ON
// would read and sort every trade.
export const MARKET_CAP_SUM_SQL = `
  SELECT COALESCE(SUM(cap.market_cap), 0) AS total
  FROM (
    SELECT DISTINCT sale_address FROM transactions WHERE created_at <= $1
  ) s
  CROSS JOIN LATERAL (
    SELECT NULLIF(t.market_cap_ae, 'NaN') AS market_cap
    FROM transactions t
    WHERE t.sale_address = s.sale_address
      AND t.market_cap_ae IS NOT NULL
      AND t.created_at <= $1
    ORDER BY t.created_at DESC
    LIMIT 1
  ) cap`;

/** The price object as json, identical to what the json column held. */
export function priceJsonSql(alias: string, column: PriceColumn): string {
  return `transaction_price_json(${alias}.${column}_ae, ${RATE_CODES.map(
    (code) => `${alias}.rate_${code}`,
  ).join(', ')})`;
}
