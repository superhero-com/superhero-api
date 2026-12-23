import BigNumber from 'bignumber.js';
import { CURRENCIES } from '@/configs';
import { priceJson, TEST_RATES } from '@/test/harness/transaction-prices';
import { CurrencyRates } from '@/utils/types';
import { Transaction } from '../entities/transaction.entity';
import {
  buildPriceDto,
  buildRowPrices,
  PRICE_COLUMNS,
  priceInCurrencySql,
  priceJsonSql,
  priceSql,
  RATE_CODES,
  toTransactionResponseRow,
  TRANSACTION_PRICE_FIELDS,
  tradePriceColumns,
} from './transaction-prices';

const RATES = {
  usd: '0.00344456',
  eur: '0.0031732',
  aud: '0.00520112',
  brl: '0.01929424',
  cad: '0.00493004',
  chf: '0.00293214',
  gbp: '0.00265652',
  xau: '0.000000982',
};
const NO_RATES = Object.fromEntries(RATE_CODES.map((c) => [c, null])) as any;

const priceRow = (overrides: Record<string, string | null> = {}) => ({
  amount_ae: '20.435672688958921094',
  unit_price_ae: 'NaN',
  previous_buy_price_ae: null,
  buy_price_ae: '0.0000204028518534',
  market_cap_ae: 'Infinity',
  ...Object.fromEntries(RATE_CODES.map((c) => [`rate_${c}`, RATES[c]])),
  ...overrides,
});

describe('transaction prices', () => {
  // A new currency needs a migration that adds rate_<code>, replaces
  // transactions_sync_price_columns and transactions_slow_rates, and drops and
  // recreates transaction_price_json with one more argument.
  it('has a rate column for every currency, in the same order', () => {
    expect([...RATE_CODES]).toEqual(CURRENCIES.map(({ code }) => code));
  });

  describe('buildPriceDto', () => {
    it('multiplies the AE amount by each rate, as BigNumber#toJSON text', () => {
      expect(buildPriceDto('0.0000204028518534', RATES)).toEqual({
        ae: '0.0000204028518534',
        ...Object.fromEntries(
          RATE_CODES.map((c) => [
            c,
            new BigNumber('0.0000204028518534').times(RATES[c]).toJSON(),
          ]),
        ),
      });
      expect(buildPriceDto('0.0000204028518534', RATES).usd).toMatch(
        /^7\.\d+e-8$/,
      );
    });

    it('keeps the json shapes of null, NaN, Infinity and missing rates', () => {
      expect(buildPriceDto(null, RATES)).toBeNull();
      expect(buildPriceDto(undefined, RATES)).toBeNull();
      expect(buildPriceDto('NaN', RATES)).toMatchObject({
        ae: 'NaN',
        usd: 'NaN',
      });
      expect(buildPriceDto('Infinity', RATES)).toMatchObject({
        ae: 'Infinity',
        xau: 'Infinity',
      });
      expect(buildPriceDto('5', NO_RATES)).toEqual({ ae: '5', ...NO_RATES });
      expect(buildPriceDto('0', RATES)).toMatchObject({ ae: '0', usd: '0' });
    });
  });

  describe('tradePriceColumns', () => {
    const prices = {
      amount: new BigNumber('20.435672688958921094'),
      unit_price: new BigNumber('1e-12'),
      previous_buy_price: new BigNumber(NaN),
      buy_price: new BigNumber(0),
      market_cap: new BigNumber('1.5e+21'),
    };

    it.each([
      ['the latest rates', TEST_RATES],
      // A JS double with 17 digits.
      ['a long rate', { ...TEST_RATES, usd: 0.1 + 0.2 }],
      ['no rates', null],
    ])('stores what rebuilds to the same response at %s', (_, rates) => {
      const row = tradePriceColumns(prices, rates as CurrencyRates);

      const rebuilt = buildRowPrices(row);
      for (const column of PRICE_COLUMNS) {
        expect(JSON.stringify(rebuilt[column])).toBe(
          priceJson(prices[column].toString(), rates),
        );
      }
    });

    it('writes plain decimals and no json', () => {
      const row = tradePriceColumns(prices, TEST_RATES as CurrencyRates);

      expect(row).toMatchObject({
        unit_price_ae: '0.000000000001',
        previous_buy_price_ae: 'NaN',
        market_cap_ae: '1500000000000000000000',
        rate_xau: '0.000000982',
      });
      expect(Object.keys(row).sort()).toEqual(
        [...TRANSACTION_PRICE_FIELDS].sort(),
      );
    });
  });

  it('multiplies exactly as BigNumber does on any numeric text', () => {
    let seed = 11;
    const random = () =>
      (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const decimal = () =>
      new BigNumber(String(random()).slice(0, 3 + Math.floor(random() * 18)))
        .shiftedBy(Math.floor(random() * 50) - 25)
        .toFixed();
    const values = ['0', '1200', '0.5', 'NaN', 'Infinity', '-Infinity'];
    for (let i = 0; i < 2000; i++) values.push(decimal());
    for (const ae of values) {
      const rates = Object.fromEntries(
        RATE_CODES.map((code) => [code, decimal()]),
      ) as typeof RATES;
      expect(buildPriceDto(ae, rates)).toEqual({
        ae: new BigNumber(ae).toJSON(),
        ...Object.fromEntries(
          RATE_CODES.map((c) => [
            c,
            new BigNumber(ae).times(rates[c]).toJSON(),
          ]),
        ),
      });
    }
  });

  it('builds nothing when a price field was not loaded', () => {
    const row = priceRow();
    delete (row as any).rate_gbp;
    expect(buildRowPrices(row)).toBeUndefined();
  });

  it('turns a raw row back into the old response shape', () => {
    const raw = {
      tx_hash: 'th_1',
      amount: { stale: true },
      unit_price: {},
      previous_buy_price: null,
      buy_price: {},
      sell_price: null,
      market_cap: {},
      created_at: 'now',
      ...priceRow(),
    };
    const response = toTransactionResponseRow(raw);
    expect(Object.keys(response)).toEqual([
      'tx_hash',
      'amount',
      'unit_price',
      'previous_buy_price',
      'buy_price',
      'sell_price',
      'market_cap',
      'created_at',
    ]);
    expect(response.amount).toEqual(
      buildPriceDto('20.435672688958921094', RATES),
    );
    expect(response.previous_buy_price).toBeNull();
  });

  it('adds the prices to a row that has no key for them', () => {
    const row = { tx_hash: 'th_1', ...priceRow() };

    expect(toTransactionResponseRow(row)).toEqual({
      tx_hash: 'th_1',
      ...buildRowPrices(row),
    });
  });

  it('writes the SQL for each currency from its own rate column', () => {
    expect(priceSql('t', 'amount', 'ae')).toBe('t.amount_ae');
    expect(priceSql('t', 'amount', 'usd')).toBe(
      'trim_scale(t.amount_ae * t.rate_usd)',
    );
    const sql = priceInCurrencySql('t', 'buy_price', '$3');
    expect(sql).toMatch(/^CASE \$3 WHEN 'ae' THEN t\.buy_price_ae /);
    for (const code of RATE_CODES) {
      expect(sql).toContain(
        `WHEN '${code}' THEN trim_scale(t.buy_price_ae * t.rate_${code})`,
      );
    }
    expect(priceJsonSql('x', 'buy_price')).toBe(
      `transaction_price_json(x.buy_price_ae, ${RATE_CODES.map((c) => `x.rate_${c}`).join(', ')})`,
    );
  });

  describe('Transaction entity', () => {
    const load = (fields: Record<string, unknown>) => {
      const entity = Object.assign(new Transaction(), fields);
      (entity as any).loadPrices();
      return entity;
    };

    it('rebuilds the price objects after a load', () => {
      const entity = load({ tx_hash: 'th_1', ...priceRow() });
      expect(entity.amount).toEqual(
        buildPriceDto('20.435672688958921094', RATES),
      );
      expect(entity.previous_buy_price).toBeNull();
      expect(entity.market_cap).toMatchObject({ ae: 'Infinity' });
    });

    it('leaves a partial load alone', () => {
      const entity = load({ tx_hash: 'th_1', amount_ae: '1' });
      expect(entity.amount).toBeUndefined();
    });

    it('serializes in the old order without the numeric columns', () => {
      const entity = load({
        created_at: 'now',
        tx_hash: 'th_1',
        token: { symbol: 'TKN' },
        ...priceRow(),
      });
      // Unloaded fields are undefined and drop out, as they always did.
      const json = JSON.parse(JSON.stringify({ items: [entity] })).items[0];
      expect(Object.keys(json)).toEqual([
        'tx_hash',
        'amount',
        'unit_price',
        'previous_buy_price',
        'buy_price',
        'market_cap',
        'created_at',
        'token',
      ]);
      expect(TRANSACTION_PRICE_FIELDS.filter((field) => field in json)).toEqual(
        [],
      );
      expect(json.amount).toEqual(entity.amount);
    });
  });
});
