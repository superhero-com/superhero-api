import 'dotenv/config';
import { encode, Encoding } from '@aeternity/aepp-sdk';
import { INestApplication } from '@nestjs/common';
import moment from 'moment';
import request from 'supertest';
import { AePricingService } from '@/ae-pricing/ae-pricing.service';
import { CoinPrice } from '@/ae-pricing/entities/coin-price.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { repositories, startHttpApp } from '@/test/harness/http';
import { ApiKeyGuard } from '@/trending-tags/guards/api-key.guard';
import { DEX_CONTRACTS } from '../config/dex-contracts.config';
import { DexTokenSummary } from '../entities/dex-token-summary.entity';
import { DexToken } from '../entities/dex-token.entity';
import { PairSummary } from '../entities/pair-summary.entity';
import { PairTransaction } from '../entities/pair-transaction.entity';
import { Pair } from '../entities/pair.entity';
import { DexTokenSummaryService } from '../services/dex-token-summary.service';
import { DexTokenService } from '../services/dex-token.service';
import { PairHistoryService } from '../services/pair-history.service';
import { PairSummaryService } from '../services/pair-summary.service';
import { PairTransactionService } from '../services/pair-transaction.service';
import { PairService } from '../services/pair.service';
import { DexTokensController } from './dex-tokens.controller';
import { PairTransactionsController } from './pair-transactions.controller';
import { PairsController } from './pairs.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const contract = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.ContractAddress);
const account = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.AccountAddress);
const hash = (id: number) => encode(Buffer.alloc(32, id), Encoding.TxHash);

const alice = account(1);
const bob = account(2);

const WAE = DEX_CONTRACTS.wae;
const SIX = contract(1); // 6 decimals, the others have 18
const ALPHA = contract(2);
const BETA = contract(3);
const DELTA = contract(4);
const LONELY = contract(5); // in no pair
const UNKNOWN = contract(99);

const SIX_WAE = contract(11);
const WAE_ALPHA = contract(12);
const ALPHA_BETA = contract(13);
const ALPHA_DELTA = contract(14);
const WAE_DELTA = contract(15);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Of the local clock, as candles are cut from the stored local time.
const thisHour = moment().startOf('hour').valueOf();

const units = (amount: number, decimals = 18) =>
  `${amount}${'0'.repeat(decimals)}`;

const SWAP = 'swap_exact_tokens_for_tokens';
const SELL = 'swap_exact_tokens_for_ae';

d('DEX API (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;

  const http = () => request(app.getHttpServer());
  const get = async (path: string) =>
    (await http().get(`/dex/${path}`).expect(200)).body;
  const refused = async (path: string, status: number) =>
    (await http().get(`/dex/${path}`).expect(status)).body.message;
  const addresses = (rows: { address: string }[]) =>
    rows.map(({ address }) => address);

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [
        Pair,
        DexToken,
        PairTransaction,
        PairSummary,
        DexTokenSummary,
        CoinPrice,
      ],
      migrations: [],
    });
    const { dataSource } = db;
    await dataSource.synchronize();

    const token = (
      address: string,
      name: string,
      symbol: string,
      day: number,
    ) =>
      ({
        address,
        name,
        symbol,
        decimals: address === SIX ? 6 : 18,
        listed: address === WAE || address === ALPHA,
        created_at: new Date(Date.UTC(2026, 0, day)),
      }) as DexToken;
    await dataSource
      .getRepository(DexToken)
      .insert([
        token(WAE, 'Wrapped AE', 'WAE', 1),
        token(SIX, 'Six', 'USDX', 4),
        token(ALPHA, 'Alpha', 'ZED', 2),
        token(BETA, 'Beta', 'BET', 3),
        token(DELTA, 'Delta', 'DLT', 5),
        token(LONELY, 'Lonely', 'LON', 6),
      ]);

    const pair = (
      address: string,
      [token0, reserve0]: [string, string],
      [token1, reserve1]: [string, string],
      day: number,
    ) =>
      ({
        address,
        token0: { address: token0 },
        token1: { address: token1 },
        reserve0,
        reserve1,
        ratio0: Number(reserve0) / Number(reserve1),
        ratio1: Number(reserve1) / Number(reserve0),
        created_at: new Date(Date.UTC(2026, 1, day)),
      }) as unknown as Pair;
    await dataSource.getRepository(Pair).insert([
      // 1 SIX = 6 AE, 1 ALPHA = 0.5 AE, 1 BETA = 4 ALPHA.
      pair(SIX_WAE, [SIX, units(1000, 6)], [WAE, units(6000)], 3),
      pair(WAE_ALPHA, [WAE, units(100)], [ALPHA, units(200)], 1),
      pair(ALPHA_BETA, [ALPHA, units(400)], [BETA, units(100)], 5),
      // A deeper way from ALPHA to AE, at 0.6 AE.
      pair(ALPHA_DELTA, [ALPHA, units(1000)], [DELTA, units(1000)], 2),
      pair(WAE_DELTA, [WAE, units(600)], [DELTA, units(1000)], 4),
    ]);

    let id = 0;
    const trade = (
      pairAddress: string,
      at: number,
      ratio1: number,
      [volume0, volume1]: [string, string],
      extra: Partial<PairTransaction> = {},
    ) =>
      ({
        tx_hash: hash(++id),
        pair: { address: pairAddress },
        account_address: alice,
        tx_type: SWAP,
        ratio0: String(1 / ratio1),
        ratio1: String(ratio1),
        volume0,
        volume1,
        created_at: new Date(at),
        ...extra,
      }) as PairTransaction;
    const sixTrade = (at: number, price: number, ae: number, extra = {}) =>
      trade(SIX_WAE, at, price * 1e12, ['0', units(ae)], extra);
    await dataSource.getRepository(PairTransaction).insert([
      sixTrade(thisHour - 40 * DAY, 1, 100),
      sixTrade(thisHour - 10 * DAY, 2, 10),
      sixTrade(thisHour - 2 * DAY, 4, 5, { account_address: bob }),
      sixTrade(thisHour - 3 * HOUR + 10 * MINUTE, 5, 1, { tx_type: SELL }),
      sixTrade(thisHour - 3 * HOUR + 40 * MINUTE, 8, 2),
      sixTrade(thisHour - 2 * HOUR + 5 * MINUTE, 6, 3),
      trade(ALPHA_BETA, thisHour - 5 * HOUR, 0.5, [units(7), units(3)], {
        account_address: bob,
      }),
      trade(ALPHA_BETA, thisHour - 4 * HOUR, 0.25, [units(8), units(2)]),
    ]);

    const rates = (usd: number) =>
      Object.fromEntries(
        ['usd', 'eur', 'aud', 'brl', 'cad', 'chf', 'gbp', 'xau'].map((code) => [
          code,
          code === 'usd' ? usd : 1,
        ]),
      ) as unknown as CoinPrice['rates'];
    await dataSource.getRepository(CoinPrice).insert([
      { rates: rates(0.5), created_at: new Date(thisHour - 60 * DAY) },
      { rates: rates(0.25), created_at: new Date(thisHour - DAY) },
    ]);

    app = await startHttpApp(
      {
        controllers: [
          PairsController,
          PairTransactionsController,
          DexTokensController,
        ],
        providers: [
          PairTransactionService,
          ...repositories(
            dataSource,
            Pair,
            DexToken,
            PairTransaction,
            PairSummary,
            DexTokenSummary,
          ),
          {
            provide: PairService,
            useValue: new PairService(
              dataSource.getRepository(Pair),
              {} as any,
            ),
          },
          {
            provide: AePricingService,
            useValue: new AePricingService(
              {} as any,
              dataSource.getRepository(CoinPrice),
            ),
          },
          {
            provide: PairHistoryService,
            inject: [AePricingService],
            useFactory: (pricing: AePricingService) =>
              new PairHistoryService({} as any, dataSource, pricing),
          },
          PairSummaryService,
          DexTokenService,
          {
            provide: DexTokenSummaryService,
            inject: [AePricingService, DexTokenService],
            useFactory: (pricing: AePricingService, tokens: DexTokenService) =>
              new DexTokenSummaryService(
                dataSource.getRepository(DexTokenSummary),
                dataSource.getRepository(DexToken),
                dataSource.getRepository(Pair),
                dataSource,
                pricing,
                tokens,
              ),
          },
        ],
      },
      (builder) =>
        builder
          .overrideGuard(ApiKeyGuard)
          .useValue({ canActivate: () => true }),
    );
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.drop();
  }, 60_000);

  describe('GET /dex/pairs', () => {
    const list = async (query = '') => (await get(`pairs?${query}`)).items;

    it('lists every pair with its tokens, newest first', async () => {
      const { items, meta } = await get('pairs');

      expect(addresses(items)).toEqual([
        ALPHA_BETA,
        WAE_DELTA,
        SIX_WAE,
        ALPHA_DELTA,
        WAE_ALPHA,
      ]);
      expect(items[0]).toMatchObject({
        token0: { symbol: 'ZED' },
        token1: { symbol: 'BET' },
        transactions_count: 2,
      });
      expect(meta).toMatchObject({ currentPage: 1, itemsPerPage: 100 });
    });

    it.each([
      ['order_direction=ASC', WAE_ALPHA],
      ['order_by=transactions_count', SIX_WAE],
    ])('sorts by %s', async (query, first) => {
      expect((await list(query))[0].address).toBe(first);
    });

    it.each([
      ['six', [SIX_WAE]],
      ['usdx', [SIX_WAE]],
      ['beta', [ALPHA_BETA]],
      ['dlt', [WAE_DELTA, ALPHA_DELTA]],
    ])(
      'finds "%s" in the names and symbols of both tokens',
      async (q, found) => {
        expect(addresses(await list(`search=${q}`))).toEqual(found);
      },
    );

    it('finds the pairs of a token on either side, also within a search', async () => {
      expect(addresses(await list(`token_address=${WAE}`))).toEqual([
        WAE_DELTA,
        SIX_WAE,
        WAE_ALPHA,
      ]);
      expect(
        addresses(await list(`token_address=${WAE}&search=alpha`)),
      ).toEqual([WAE_ALPHA]);
    });

    it('serves the requested page', async () => {
      const { items, meta } = await get('pairs?page=2&limit=2');

      expect(addresses(items)).toEqual([SIX_WAE, ALPHA_DELTA]);
      expect(meta).toMatchObject({ currentPage: 2, itemsPerPage: 2 });
    });

    it('brings a page or a limit out of range back into it', async () => {
      expect((await get('pairs?page=0&limit=1000')).meta).toMatchObject({
        currentPage: 1,
        itemsPerPage: 100,
      });
      expect((await get('pairs?limit=0')).meta.itemsPerPage).toBe(1);
    });

    it.each([
      ['order_by=address', 'Invalid order_by value: address'],
      ['order_direction=down', 'Invalid order_direction value: down'],
      ['token_address=ct_1', 'token_address must be a valid contract address'],
      ['page=first', 'Validation failed (numeric string is expected)'],
    ])('refuses %s', async (query, message) => {
      expect(await refused(`pairs?${query}`, 400)).toBe(message);
    });
  });

  describe('GET /dex/pairs/:address', () => {
    it('serves the pair with its tokens and trade count', async () => {
      expect(await get(`pairs/${SIX_WAE}`)).toMatchObject({
        address: SIX_WAE,
        token0: { address: SIX, decimals: 6 },
        token1: { address: WAE },
        reserve1: units(6000),
        transactions_count: 6,
      });
      expect(await get(`pairs/${WAE_DELTA}`)).toMatchObject({
        transactions_count: 0,
      });
    });

    it.each(['', '/history', '/summary', '/preview'])(
      'answers 404 for an unknown pair and 400 for a malformed one%s',
      async (path) => {
        expect(await refused(`pairs/${UNKNOWN}${path}`, 404)).toBe(
          `Pair with address ${UNKNOWN} not found`,
        );
        expect(await refused(`pairs/null${path}`, 400)).toBe(
          'address must be a valid contract address',
        );
      },
    );
  });

  describe('GET /dex/pairs/from/:from_token/to/:to_token', () => {
    it('finds the pair whichever token comes first', async () => {
      expect(await get(`pairs/from/${SIX}/to/${WAE}`)).toMatchObject({
        address: SIX_WAE,
        token0: { address: SIX },
      });
      expect(await get(`pairs/from/${WAE}/to/${SIX}`)).toMatchObject({
        address: SIX_WAE,
      });
    });

    it('answers 404 for two tokens without a common pair', async () => {
      expect(await refused(`pairs/from/${SIX}/to/${ALPHA}`, 404)).toBe(
        `Pair with from token ${SIX} and to token ${ALPHA} not found`,
      );
    });
  });

  describe('GET /dex/pairs/from/:from_token/to/:to_token/providers', () => {
    const providers = async (from: string, to: string) => {
      const found = await get(`pairs/from/${from}/to/${to}/providers`);
      return {
        ...found,
        paths: found.paths.map(addresses),
        directPairs: addresses(found.directPairs),
      };
    };

    it.each([
      [ALPHA, WAE, [ALPHA_DELTA, WAE_DELTA]],
      [WAE, ALPHA, [WAE_DELTA, ALPHA_DELTA]],
    ])('finds the direct pair and the way around it', async (from, to, way) => {
      expect(await providers(from, to)).toEqual({
        paths: [[WAE_ALPHA], way],
        directPairs: [WAE_ALPHA],
        hasDirectPath: true,
        totalPaths: 2,
      });
    });

    it('finds the way through a third token when there is no direct pair', async () => {
      expect(await providers(SIX, ALPHA)).toEqual({
        paths: [[SIX_WAE, WAE_ALPHA]],
        directPairs: [],
        hasDirectPath: false,
        totalPaths: 1,
      });
    });

    it('answers 404 when no path joins the tokens', async () => {
      expect(
        await refused(`pairs/from/${LONELY}/to/${WAE}/providers`, 404),
      ).toBe(`No swap paths found from token ${LONELY} to token ${WAE}`);
    });
  });

  const quotes = (candles: any[]) =>
    candles.map(({ quote: { open, high, low, close, volume } }) => [
      Number(open),
      Number(high),
      Number(low),
      Number(close),
      volume,
    ]);

  describe('GET /dex/pairs/:address/history', () => {
    const history = (query: string, address = SIX_WAE) =>
      get(`pairs/${address}/history?${query}`);

    it('serves hourly candles of the second token in the first by default', async () => {
      const candles = await history('', ALPHA_BETA);

      // [open, high, low, close, volume]; a candle opens at the last close.
      expect(quotes(candles)).toEqual([
        [2, 2, 2, 2, 7],
        [2, 4, 4, 4, 8],
      ]);
      expect(candles[0].quote).toMatchObject({
        convertedTo: 'ZED',
        symbol: 'BET',
      });
      expect(
        Date.parse(candles[0].timeClose) - Date.parse(candles[0].timeOpen),
      ).toBe(HOUR);
    });

    it('pages through the candles from the newest, in AE or at the rate of their day', async () => {
      const newest = 'from_token=token1&interval=3600&limit=2';

      expect(quotes(await history(newest))).toEqual([
        [5, 8, 5, 8, 3],
        [8, 6, 6, 6, 3],
      ]);
      expect(quotes(await history(`${newest}&page=2`))).toEqual([
        [2, 2, 2, 2, 10],
        [2, 4, 4, 4, 5],
      ]);

      expect(quotes(await history(`${newest}&convertTo=usd`))).toEqual([
        [1.25, 2, 1.25, 2, 0.75],
        [2, 1.5, 1.5, 1.5, 0.75],
      ]);
      const older = await history(`${newest}&page=2&convertTo=usd`);
      expect(quotes(older)[0]).toEqual([1, 1, 1, 1, 5]);
      expect(older[0].quote.convertedTo).toBe('usd');
    });

    it.each([60, 86_400])('accepts an interval of %i s', async (interval) => {
      const [first] = await history(`interval=${interval}`);
      expect(Date.parse(first.timeClose) - Date.parse(first.timeOpen)).toBe(
        interval * 1000,
      );
    });

    it.each([59, 86_401])('refuses an interval of %i s', async (interval) => {
      expect(
        await refused(`pairs/${SIX_WAE}/history?interval=${interval}`, 400),
      ).toBe('interval must be between 60 and 86400 seconds');
    });

    it('refuses a currency it cannot convert to', async () => {
      expect(
        await refused(`pairs/${ALPHA_BETA}/history?convertTo=usd`, 400),
      ).toContain('this pool is not quoted against AE');
    });
  });

  describe('GET /dex/pairs/:address/summary', () => {
    it('sums the traded AE and stores the summary with the pair', async () => {
      const summary = await get(`pairs/${SIX_WAE}/summary`);

      expect(summary).toMatchObject({
        pair_address: SIX_WAE,
        volume_token: WAE,
        token_position: '1',
        total_volume: { ae: '121', usd: '30.25' },
        pair: { address: SIX_WAE, token0: { address: SIX } },
      });
      // The price of the volume token in the other one, which the web labels so:
      // AE falls as the token goes from 5, 4 and 2 AE to 6.
      expect(
        ['24h', '7d', '30d'].map((period) => [
          summary.change[period].volume.ae,
          Number(summary.change[period].price_change.percentage).toFixed(2),
        ]),
      ).toEqual([
        ['6', '-16.67'],
        ['11', '-33.33'],
        ['21', '-66.67'],
      ]);
      expect(await get(`pairs/${SIX_WAE}`)).toMatchObject({
        summary: { total_volume: { ae: '121' } },
      });
    });

    it('takes the token to price against', async () => {
      expect(await get(`pairs/${SIX_WAE}/summary?token=${SIX}`)).toMatchObject({
        volume_token: SIX,
        token_position: '0',
      });
    });
  });

  describe('GET /dex/pairs/:address/preview', () => {
    const preview = async (query = '') => {
      const { result, timeframe } = await get(
        `pairs/${SIX_WAE}/preview${query}`,
      );
      return [timeframe, ...result.map((p) => Number(p.last_price))];
    };

    it('serves the last price of each hour of the last 7 days, newest first', async () => {
      expect(await preview()).toEqual(['7 days', 6, 8, 4]);
    });

    it('covers a day or a month on request', async () => {
      expect(await preview('?interval=1d')).toEqual(['1 day', 6, 8, 5]);
      const [timeframe, ...prices] = await preview('?interval=30d');
      expect(timeframe).toBe('30 days');
      expect(prices.slice(-2)).toEqual([4, 2]);
    });

    it('refuses any other interval', async () => {
      expect(await refused(`pairs/${SIX_WAE}/preview?interval=1y`, 400)).toBe(
        'interval must be one of: 1d, 7d, 30d',
      );
    });
  });

  describe('GET /dex/transactions', () => {
    const list = async (query = '') =>
      (await get(`transactions?${query}`)).items;
    const hashes = async (query = '') =>
      (await list(query)).map(({ tx_hash }) => tx_hash);
    const iso = (at: number) => new Date(at).toISOString();

    it('lists the trades with their pair and tokens, newest first', async () => {
      const { items, meta } = await get('transactions');

      expect(items.map(({ tx_hash }) => tx_hash)).toEqual(
        [6, 5, 4, 8, 7, 3, 2, 1].map(hash),
      );
      expect(items[0]).toMatchObject({
        volume1: units(3),
        pair: {
          address: SIX_WAE,
          token0: { symbol: 'USDX' },
          token1: { symbol: 'WAE' },
        },
      });
      expect(meta).toMatchObject({ currentPage: 1, itemsPerPage: 100 });
    });

    it.each([
      ['pair', `pair_address=${ALPHA_BETA}`, [8, 7]],
      ['token on the first side', `token_address=${ALPHA}`, [8, 7]],
      ['token on the second side', `token_address=${BETA}`, [8, 7]],
      ['account', `account_address=${bob}`, [7, 3]],
      ['type', `tx_type=${SELL}`, [4]],
      [
        'pair and account',
        `pair_address=${SIX_WAE}&account_address=${bob}`,
        [3],
      ],
    ])('filters by %s', async (_, query, found) => {
      expect(await hashes(query)).toEqual(found.map(hash));
    });

    it('includes the trades made exactly at either end of a period', async () => {
      const from = iso(thisHour - 10 * DAY);
      const to = iso(thisHour - 2 * DAY);

      expect(await hashes(`from_date=${from}&to_date=${to}`)).toEqual(
        [3, 2].map(hash),
      );
      expect(await hashes(`to_date=${to}`)).toEqual([3, 2, 1].map(hash));
      expect(await hashes(`from_date=${iso(thisHour - 4 * HOUR)}`)).toEqual(
        [6, 5, 4, 8].map(hash),
      );
      expect(await hashes('from_date=&to_date=')).toHaveLength(8);
    });

    it('sorts and pages on request', async () => {
      expect(await hashes('order_direction=ASC&page=2&limit=3')).toEqual(
        [7, 8, 4].map(hash),
      );
      expect((await hashes('order_by=tx_type&order_direction=ASC'))[0]).toBe(
        hash(4),
      );
    });

    it('brings a page or a limit out of range back into it', async () => {
      expect((await get('transactions?page=0&limit=1000')).meta).toMatchObject({
        currentPage: 1,
        itemsPerPage: 100,
      });
    });

    it.each([
      ['order_by=volume0', 'Invalid order_by value: volume0'],
      ['order_direction=down', 'Invalid order_direction value: down'],
      [
        'from_date=soon',
        'Invalid from_date value: soon. Expected an ISO-8601 date string.',
      ],
      [
        'to_date=later',
        'Invalid to_date value: later. Expected an ISO-8601 date string.',
      ],
      ['pair_address=ct_1', 'pair_address must be a valid contract address'],
      ['token_address=ct_1', 'token_address must be a valid contract address'],
      [
        'account_address=bob',
        'account_address must be a valid account address',
      ],
    ])('refuses %s', async (query, message) => {
      expect(await refused(`transactions?${query}`, 400)).toBe(message);
    });

    it('serves one trade by its hash', async () => {
      expect(await get(`transactions/${hash(4)}`)).toMatchObject({
        tx_hash: hash(4),
        tx_type: SELL,
        pair: { token1: { address: WAE } },
      });
      expect(await refused(`transactions/${hash(99)}`, 404)).toBe(
        `Pair transaction with hash ${hash(99)} not found`,
      );
      expect(await refused('transactions/th_1', 400)).toBe(
        'txHash must be a valid transaction hash',
      );
    });

    it('lists the trades of one pair', async () => {
      const path = `transactions/pair/${SIX_WAE}`;
      const ofPair = async (query = '') => {
        const { items, meta } = await get(`${path}?${query}`);
        return [meta.currentPage, items.map(({ tx_hash }) => tx_hash)];
      };

      expect(await ofPair()).toEqual([1, [6, 5, 4, 3, 2, 1].map(hash)]);
      expect(await ofPair('page=2&limit=2&order_direction=ASC')).toEqual([
        2,
        [3, 4].map(hash),
      ]);
      const [, byType] = await ofPair('order_by=tx_type&order_direction=ASC');
      expect(byType[0]).toBe(hash(4));
      expect(await refused(`${path}?order_by=volume0`, 400)).toBe(
        'Invalid order_by value: volume0',
      );
    });
  });

  describe('GET /dex/tokens', () => {
    const list = async (query = '') => (await get(`tokens?${query}`)).items;
    const symbols = async (query = '') =>
      (await list(query)).map(({ symbol }) => symbol);

    // Each order differs from the others, so no field can stand in for another.
    const ASCENDING: Record<string, string> = {
      pairs_count: 'USDX ZED WAE BET DLT LON',
      price: 'ZED USDX DLT BET LON WAE',
      tvl: 'WAE BET LON USDX ZED DLT',
      '24hchange': 'LON DLT USDX WAE BET ZED',
      '24hvolume': 'BET LON WAE ZED DLT USDX',
      '7dchange': 'DLT WAE ZED LON USDX BET',
      '7dvolume': 'USDX BET DLT LON ZED WAE',
      '30dchange': 'WAE ZED LON DLT BET USDX',
      '30dvolume': 'LON USDX BET WAE DLT ZED',
    };

    beforeAll(async () => {
      // As text these would sort differently.
      const value = (field: string, symbol: string) =>
        [-20, 3, 9, 10, 25, 100][ASCENDING[field].split(' ').indexOf(symbol)];
      const tokens = db.dataSource.getRepository(DexToken);
      const summaries = db.dataSource.getRepository(DexTokenSummary);
      for (const { address, symbol } of await tokens.find()) {
        await tokens.update(address, {
          pairs_count: value('pairs_count', symbol),
          price: { ae: String(value('price', symbol)) } as any,
        });
        const change = (period: string) => ({
          percentage: String(value(`${period}change`, symbol)),
          volume: { ae: String(value(`${period}volume`, symbol)) },
        });
        // The summary endpoint may have stored one already.
        await summaries.save({
          token_address: address,
          total_volume: { ae: String(value('tvl', symbol)) } as any,
          change: {
            '24h': change('24h'),
            '7d': change('7d'),
            '30d': change('30d'),
          } as any,
        });
      }
    });

    it('lists every token with its summary, newest first', async () => {
      const { items, meta } = await get('tokens');

      expect(items.map(({ symbol }) => symbol)).toEqual([
        'LON',
        'DLT',
        'USDX',
        'BET',
        'ZED',
        'WAE',
      ]);
      expect(items[0].summary).toMatchObject({ total_volume: { ae: '9' } });
      expect(meta).toMatchObject({ currentPage: 1, itemsPerPage: 100 });
    });

    it.each([
      ...Object.entries(ASCENDING),
      ['name', 'ZED BET DLT LON USDX WAE'],
      ['symbol', 'BET DLT LON USDX WAE ZED'],
      ['created_at', 'WAE ZED BET USDX DLT LON'],
      ['anything_else', 'WAE ZED BET USDX DLT LON'],
    ])('sorts by %s', async (field, ascending) => {
      const order = `order_by=${field}&order_direction=`;

      expect(await symbols(`${order}ASC`)).toEqual(ascending.split(' '));
      expect(await symbols(`${order}DESC`)).toEqual(
        ascending.split(' ').reverse(),
      );
    });

    it('searches the names and symbols', async () => {
      expect(await symbols('search=alph')).toEqual(['ZED']);
      expect(await symbols('search=usdx')).toEqual(['USDX']);
      expect(await symbols('search=nothing')).toEqual([]);
    });

    it.each([
      ['true', ['ZED', 'WAE']],
      ['1', ['ZED', 'WAE']],
      ['TRUE', ['ZED', 'WAE']],
      ['false', ['LON', 'DLT', 'USDX', 'BET']],
      ['0', ['LON', 'DLT', 'USDX', 'BET']],
      ['', ['LON', 'DLT', 'USDX', 'BET', 'ZED', 'WAE']],
    ])('filters with listed=%s', async (listed, found) => {
      expect(await symbols(`listed=${listed}`)).toEqual(found);
    });

    it('refuses another value of listed', async () => {
      expect(await refused('tokens?listed=yes', 400)).toBe(
        "Invalid listed value: yes. Expected 'true' or 'false'.",
      );
    });

    it('serves the requested page, within the allowed range', async () => {
      const page = await get('tokens?page=2&limit=2');

      expect(page.items.map(({ symbol }) => symbol)).toEqual(['USDX', 'BET']);
      expect(page.meta.currentPage).toBe(2);
      expect((await get('tokens?page=0&limit=1000')).meta).toMatchObject({
        currentPage: 1,
        itemsPerPage: 100,
      });
    });
  });

  describe('GET /dex/tokens/:address', () => {
    it('serves the token', async () => {
      expect(await get(`tokens/${SIX}`)).toMatchObject({
        address: SIX,
        symbol: 'USDX',
        decimals: 6,
      });
    });

    it.each(['', '/price', '/price/analysis', '/summary', '/history'])(
      'answers 404 for an unknown token and 400 for a malformed one%s',
      async (path) => {
        expect(await refused(`tokens/${UNKNOWN}${path}`, 404)).toBe(
          `DEX token with address ${UNKNOWN} not found`,
        );
        expect(await refused(`tokens/ct_1${path}`, 400)).toBe(
          'address must be a valid contract address',
        );
      },
    );
  });

  describe('GET /dex/tokens/:address/price', () => {
    it.each([
      ['through its own AE pool', SIX, 6],
      ['through its own AE pool, though a deeper way exists', ALPHA, 0.5],
      ['through a second token', BETA, 2],
      ['which is 1 for wrapped AE', WAE, 1],
    ])('serves the AE price %s', async (_, address, price) => {
      const body = await get(`tokens/${address}/price`);

      expect(Number(body.price)).toBeCloseTo(price, 10);
      expect(body.token.address).toBe(address);
    });

    it('serves no price for a token without a pool', async () => {
      expect(await get(`tokens/${LONELY}/price`)).toMatchObject({
        price: null,
        token: { address: LONELY },
      });
    });
  });

  describe('GET /dex/tokens/:address/price/analysis', () => {
    const analysis = (address: string, query = '') =>
      get(`tokens/${address}/price/analysis?${query}`);

    it('compares every way to AE', async () => {
      const found = await analysis(ALPHA);

      expect(addresses(found.bestPath)).toEqual([WAE_ALPHA]);
      expect(
        found.allPaths.map(({ path, liquidity }) => [
          addresses(path),
          liquidity,
        ]),
      ).toEqual([
        [[ALPHA_DELTA, WAE_DELTA], 600],
        [[WAE_ALPHA], 100],
      ]);
      expect(Number(found.price)).toBeCloseTo(0.5, 10);
      expect(Number(found.medianPrice)).toBeCloseTo(0.55, 10);
      // Weighted by the 100 and 600 AE behind each way.
      expect(Number(found.liquidityWeightedPrice)).toBeCloseTo(41 / 70, 10);
      // 0.9 per pool on each way, scaled by 700 of the 1000 AE for full trust.
      expect(found.confidence).toBeCloseTo(((0.9 + 0.81) / 2) * 0.7, 10);
    });

    it('prices against another base token', async () => {
      const found = await analysis(BETA, `base_token=${ALPHA}`);

      expect(Number(found.price)).toBeCloseTo(4, 10);
    });

    it('answers 404 when no path leads to the base token', async () => {
      expect(await refused(`tokens/${LONELY}/price/analysis`, 404)).toBe(
        `No price paths found for token ${LONELY}`,
      );
      expect(
        await refused(`tokens/${SIX}/price/analysis?base_token=ct_1`, 400),
      ).toBe('base_token must be a valid contract address');
    });
  });

  it('GET /dex/tokens/:address/summary sums the AE traded in every pool', async () => {
    const summary = await get(`tokens/${SIX}/summary`);

    expect(summary).toMatchObject({
      address: SIX,
      total_volume: { ae: '121', usd: '30.25' },
      change: {
        '24h': { volume: { ae: '6' } },
        '7d': { volume: { ae: '11' } },
        '30d': { volume: { ae: '21' } },
      },
    });
    expect(
      ['24h', '7d', '30d'].map((period) =>
        Math.round(Number(summary.change[period].percentage)),
      ),
    ).toEqual([20, 50, 200]);
  });

  describe('GET /dex/tokens/:address/history', () => {
    const history = (address: string, query = '') =>
      get(`tokens/${address}/history?${query}`);

    it('charts a token in AE from its AE pool', async () => {
      const newest = 'limit=2';

      const candles = await history(SIX, newest);
      expect(quotes(candles)).toEqual([
        [5, 8, 5, 8, 3],
        [8, 6, 6, 6, 3],
      ]);
      expect(candles[0].quote).toMatchObject({
        convertedTo: 'ae',
        symbol: 'USDX',
      });
      expect(
        Date.parse(candles[0].timeClose) - Date.parse(candles[0].timeOpen),
      ).toBe(HOUR);

      expect(quotes(await history(SIX, `${newest}&page=2`))).toEqual([
        [2, 2, 2, 2, 10],
        [2, 4, 4, 4, 5],
      ]);
      expect(quotes(await history(SIX, `${newest}&convertTo=usd`))[1]).toEqual([
        2, 1.5, 1.5, 1.5, 0.75,
      ]);
    });

    it('charts a token without an AE pool in the token it trades against', async () => {
      const candles = await history(BETA);

      expect(quotes(candles)).toEqual([
        [2, 2, 2, 2, 7],
        [2, 4, 4, 4, 8],
      ]);
      expect(candles[0].quote).toMatchObject({
        convertedTo: 'ZED',
        symbol: 'BET',
      });
    });

    it('answers 404 for a token in no pool', async () => {
      expect(await refused(`tokens/${LONELY}/history`, 404)).toBe(
        `No liquidity pool found to chart token ${LONELY}`,
      );
    });

    it('takes an interval of a minute to a day', async () => {
      for (const interval of [60, 86_400]) {
        const [first] = await history(SIX, `interval=${interval}`);
        expect(Date.parse(first.timeClose) - Date.parse(first.timeOpen)).toBe(
          interval * 1000,
        );
      }
      for (const interval of [59, 86_401]) {
        expect(
          await refused(`tokens/${SIX}/history?interval=${interval}`, 400),
        ).toBe('interval must be between 60 and 86400 seconds');
      }
    });
  });

  // Who may call it is covered by api-key.guard.e2e.spec.ts.
  describe('PATCH /dex/tokens/:address/listed', () => {
    const patch = (address: string, body: object) =>
      http().patch(`/dex/tokens/${address}/listed`).send(body);

    it('stores the flag', async () => {
      const { body } = await patch(BETA, { listed: true }).expect(200);
      expect(body).toMatchObject({ address: BETA, listed: true });
      expect(await get(`tokens/${BETA}`)).toMatchObject({ listed: true });

      await patch(BETA, { listed: false }).expect(200);
      expect(await get(`tokens/${BETA}`)).toMatchObject({ listed: false });
    });

    it('refuses an unknown token and a flag that is not a boolean', async () => {
      const { body } = await patch(UNKNOWN, { listed: true }).expect(404);
      expect(body.message).toBe(`DEX token with address ${UNKNOWN} not found`);
      await patch(BETA, { listed: 'yes' }).expect(400);
      await patch(BETA, {}).expect(400);
    });
  });
});
