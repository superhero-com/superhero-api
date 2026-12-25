import 'dotenv/config';
import { encode, Encoding } from '@aeternity/aepp-sdk';
import { CACHE_MANAGER, CacheModule } from '@nestjs/cache-manager';
import { INestApplication } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import moment from 'moment';
import request from 'supertest';
import { ACTIVE_NETWORK } from '@/configs';
import { ProfileCache } from '@/profile/entities/profile-cache.entity';
import { ProfileReadService } from '@/profile/services/profile-read.service';
import { skipPauses, stopClock } from '@/test/harness/clock';
import {
  createIsolatedDatabase,
  IsolatedDb,
  refuseWrites,
} from '@/test/harness/db';
import { repositories, startHttpApp } from '@/test/harness/http';
import { TokenHolder } from '@/tokens/entities/token-holders.entity';
import { Transaction } from '@/transactions/entities/transaction.entity';
import { Account } from '../entities/account.entity';
import { AccountService } from '../services/account.service';
import { BclPnlService } from '../services/bcl-pnl.service';
import { PortfolioService } from '../services/portfolio.service';
import { AccountsController } from './accounts.controller';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { npubEncode } = require('nostr-tools/nip19');

const d = process.env.DB_HOST ? describe : describe.skip;

const account = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.AccountAddress);
const [alice, bob, carol, dave] = [1, 2, 3, 4].map(account);
const DAY = 24 * 60 * 60 * 1000;

d('Accounts API (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;
  /** What the node and the middleware know. */
  let chain: {
    accounts: string[];
    names: Record<string, string>;
    isDown: boolean;
    requests: string[];
  };
  let updates: jest.SpyInstance;

  const http = (path: string) =>
    request(app.getHttpServer()).get(`/accounts${path}`);
  const get = async (path: string) => (await http(path).expect(200)).body;
  const refused = async (path: string) =>
    (await http(path).expect(400)).body.message;
  const accounts = () => db.dataSource.getRepository(Account);
  const store = (...rows: Partial<Account>[]) => accounts().insert(rows);
  /** Waits for the writes that an answer does not wait for. */
  const written = () =>
    Promise.all(updates.mock.results.map(({ value }) => value));
  const storeTrades = (address: string, ...amounts: string[]) =>
    db.dataSource.getRepository(Transaction).insert(
      amounts.map((amount_ae, i) => ({
        tx_hash: `th_${address}_${i}`,
        sale_address: 'ct_sale',
        tx_type: i ? 'sell' : 'buy',
        block_height: 1,
        address,
        amount_ae,
      })),
    );

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Account, ProfileCache, TokenHolder, Transaction],
      migrations: [],
    });
    const { dataSource } = db;
    await dataSource.synchronize();

    // Both are covered by their own specs, so here they answer with what they
    // were asked for.
    const iso = (date?: moment.Moment | Date) => date && moment(date).toJSON();
    const portfolio = {
      resolveAccountAddress: async (address: string) =>
        address === 'alice.chain' ? alice : address,
      getPortfolioHistory: async (
        address: string,
        { startDate, endDate, ...options }: any,
      ) => ({
        address,
        startDate: iso(startDate),
        endDate: iso(endDate),
        ...options,
      }),
      getCurrentPortfolioValue: async (address: string, convertTo: string) => ({
        address,
        convertTo,
      }),
      // One point per interval: it rises in AE and falls in USD.
      getPnlTimeSeries: async (
        address: string,
        { startDate, endDate, interval }: any,
      ) => {
        const seconds = endDate.diff(startDate, 'seconds');
        const count = address === bob ? 0 : Math.floor(seconds / interval) + 1;
        return Array.from({ length: count }, (_, i) => ({
          gain: { ae: i, usd: -i },
        }));
      },
    };
    const pnl = {
      calculateTradingStats: async (
        address: string,
        start: Date,
        end: Date,
      ) => ({
        topWin: { address, start: iso(start), end: iso(end) },
        unrealizedProfit: { ae: 1, usd: 2 },
        winRate: 3,
        avgDurationSeconds: 4,
        totalTrades: 5,
        winningTrades: 6,
      }),
    };

    app = await startHttpApp({
      imports: [CacheModule.register()],
      controllers: [AccountsController],
      providers: [
        AccountService,
        ...repositories(dataSource, Account, TokenHolder, Transaction),
        { provide: PortfolioService, useValue: portfolio },
        { provide: BclPnlService, useValue: pnl },
        {
          provide: ProfileReadService,
          useValue: new ProfileReadService(
            dataSource.getRepository(ProfileCache),
            dataSource.getRepository(Account),
            { isConfigured: () => false } as any,
            { config: { enabled: false } } as any,
          ),
        },
      ],
    });
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query(
      'TRUNCATE accounts, profile_cache, token_holder, transactions',
    );
    await app.get(CACHE_MANAGER).clear();
    chain = { accounts: [], names: {}, isDown: false, requests: [] };
    updates = jest.spyOn(accounts(), 'update');
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      chain.requests.push(url);
      const reply = (status: number, body: unknown = {}) =>
        new Response(JSON.stringify(body), { status });
      if (chain.isDown) return reply(503);

      const node = url.split(`${ACTIVE_NETWORK.url}/v3/accounts/`)[1];
      if (node && !node.includes('/')) {
        return chain.accounts.includes(node)
          ? reply(200, { id: node })
          : reply(404);
      }
      const [, owner] = /accounts\/([^/]+)\/names\/pointees/.exec(url) ?? [];
      const pointers = (id: string) => [{ key: 'account_pubkey', id }];
      if (owner) {
        const name = chain.names[owner];
        return reply(200, {
          data: name
            ? [{ active: true, name, tx: { pointers: pointers(owner) } }]
            : [],
        });
      }
      const [address] =
        Object.entries(chain.names).find(([, name]) =>
          url.endsWith(`/v3/names/${name}`),
        ) ?? [];
      return address
        ? reply(200, {
            active: true,
            ownership: { current: address },
            pointers: pointers(address),
          })
        : reply(404);
    });
  });

  afterEach(async () => {
    try {
      await written();
    } finally {
      jest.restoreAllMocks();
      jest.useRealTimers();
    }
  });

  describe('GET /accounts', () => {
    const list = async (query = '') => (await get(`?${query}`)).items;
    const found = async (query: string) =>
      (await list(query)).map(({ address }) => address);

    // Each order differs from the others, so no field can stand in for another.
    it.each([
      ['total_volume', [alice, bob, carol, dave]],
      ['total_tx_count', [bob, alice, carol, dave]],
      ['total_buy_tx_count', [carol, bob, alice, dave]],
      ['total_sell_tx_count', [dave, bob, carol, alice]],
      ['total_created_tokens', [alice, carol, bob, dave]],
      ['total_invitation_count', [alice, dave, carol, bob]],
      ['total_claimed_invitation_count', [bob, carol, dave, alice]],
      ['total_revoked_invitation_count', [dave, carol, bob, alice]],
      ['created_at', [carol, dave, alice, bob]],
    ])('sorts by %s', async (field, ascending) => {
      // The other fields are the same for all four.
      const values = [2, 9, 10, 100];
      await store(
        ...ascending.map((address, i) => ({
          address,
          [field]:
            field === 'created_at'
              ? new Date(Date.UTC(2026, 0, values[i]))
              : field === 'total_volume'
                ? new BigNumber(values[i])
                : values[i],
        })),
      );

      expect(await found(`order_by=${field}&order_direction=ASC`)).toEqual(
        ascending,
      );
      expect(await found(`order_by=${field}`)).toEqual(
        [...ascending].reverse(),
      );
    });

    it('lists the largest volumes first, 100 a page, by default', async () => {
      await store(
        { address: alice, total_volume: new BigNumber(9) },
        { address: bob, total_volume: new BigNumber(100) },
        { address: carol, total_volume: new BigNumber(20) },
      );

      const { items, meta } = await get('');
      expect(items.map(({ address }) => address)).toEqual([bob, carol, alice]);
      expect(meta).toMatchObject({ currentPage: 1, itemsPerPage: 100 });
      expect(await found('page=2&limit=1')).toEqual([carol]);
    });

    it('finds a part of an address or of any name of an account', async () => {
      await store(
        { address: alice, chain_name: 'wonderland.chain' },
        { address: bob },
        { address: carol },
      );
      await db.dataSource.getRepository(ProfileCache).insert([
        { address: bob, public_name: 'Builder', fullname: 'Bob B.' },
        { address: carol, chain_name: 'xmas.chain', username: 'caroling' },
      ]);

      expect(await found('search=WONDER')).toEqual([alice]);
      expect(await found('search=builder')).toEqual([bob]);
      expect(await found('search=bob%20b')).toEqual([bob]);
      expect(await found('search=xmas')).toEqual([carol]);
      expect(await found('search=%20Caroling%20')).toEqual([carol]);
      expect(await found(`search=${bob.slice(3, 20)}`)).toEqual([bob]);
      expect(await found('search=nobody')).toEqual([]);
      expect(await found('search=%20%20')).toHaveLength(3);
      expect(await found(`search=${'a'.repeat(100)}`)).toEqual([]);
    });

    it('finds a trader who has no account row yet', async () => {
      await storeTrades(alice, '3', '4');

      expect(await list(`search=${alice}`)).toMatchObject([
        { address: alice, total_volume: '7', total_tx_count: 2 },
      ]);
    });

    it('still finds an account when its totals cannot be updated', async () => {
      await store({ address: alice, total_tx_count: 1 });
      await storeTrades(alice, '3', '4');
      const allow = await refuseWrites(db.dataSource, 'accounts');
      try {
        expect(await list(`search=${alice}`)).toMatchObject([
          { address: alice, total_tx_count: 1 },
        ]);
      } finally {
        await allow();
      }
    });

    it('narrows to the accounts with a Nostr key', async () => {
      await store(
        { address: alice, links: { nostr: 'a'.repeat(64) } },
        { address: bob, links: { nostr: '' } },
        { address: carol, links: { x: 'carol' } },
      );

      expect(await found('has_nostr=true')).toEqual([alice]);
      expect(await found('has_nostr=1')).toEqual([alice]);
      expect(await found('has_nostr=false')).toHaveLength(3);
    });

    it.each([
      ['page=0', 'Page must be greater than or equal to 1'],
      ['limit=0', 'Limit must be between 1 and 100'],
      ['limit=101', 'Limit must be between 1 and 100'],
      ['order_by=bio', 'Invalid order_by value: bio'],
      ['order_direction=down', 'Invalid order_direction value: down'],
      [`search=${'a'.repeat(101)}`, 'search must be at most 100 characters'],
    ])('refuses %s', async (query, message) => {
      expect(await refused(`?${query}`)).toBe(message);
    });
  });

  describe('GET /accounts/by-nostr', () => {
    const [A, B, C] = ['a', 'b', 'c'].map((char) => char.repeat(64));
    const resolve = (...keys: string[]) =>
      get(`/by-nostr?pubkeys=${encodeURIComponent(keys.join())}`);

    beforeEach(() =>
      store(
        { address: alice, chain_name: 'alice.chain', links: { nostr: A } },
        { address: bob, links: { nostr: npubEncode(B) } },
        { address: carol, links: { nostr: 'broken' } },
        { address: dave, links: { nostr: '' } },
      ),
    );

    it('finds the accounts by hex key or npub, however they are stored', async () => {
      const aliceRef = {
        nostr_pubkey: A,
        address: alice,
        chain_name: 'alice.chain',
      };
      const bobRef = { nostr_pubkey: B, address: bob, chain_name: null };

      expect(await resolve(A, B, C)).toEqual(
        expect.arrayContaining([aliceRef, bobRef]),
      );
      expect(await resolve(npubEncode(A), ` ${A} `, C)).toEqual([aliceRef]);
      expect(await resolve(npubEncode(B))).toEqual([bobRef]);
    });

    it('names one account for a key that two have linked', async () => {
      await accounts().update(carol, { links: { nostr: A } });

      expect(await resolve(A)).toHaveLength(1);
    });

    it('finds nothing without a valid key', async () => {
      expect(await get('/by-nostr')).toEqual([]);
      expect(await resolve('  ', '')).toEqual([]);
      expect(await resolve('broken', 'npub1broken')).toEqual([]);
    });

    it('takes at most 200 keys', async () => {
      expect(await resolve(...Array(200).fill(A))).toHaveLength(1);
      expect(
        await refused(`/by-nostr?pubkeys=${Array(201).fill(A).join()}`),
      ).toBe('At most 200 pubkeys per request');
    });
  });

  describe('GET /accounts/search', () => {
    it('finds 8 accounts by default, named ones first, then by volume', async () => {
      await store(
        { address: alice, total_volume: new BigNumber(1000) },
        ...Array.from({ length: 9 }, (_, i) => ({
          address: account(10 + i),
          chain_name: `ak_fan${i}.chain`,
          total_volume: new BigNumber(i),
        })),
      );

      const found = await get('/search?q=AK_');
      expect(found).toHaveLength(8);
      expect(found[0]).toEqual({
        address: account(18),
        chain_name: 'ak_fan8.chain',
      });
      expect((await get('/search?q=ak_&limit=10'))[9]).toEqual({
        address: alice,
        chain_name: null,
      });
    });

    it('finds nothing without a term and refuses a long one', async () => {
      await store({ address: alice });

      expect(await get('/search')).toEqual([]);
      expect(await get('/search?q=%20')).toEqual([]);
      expect(await get(`/search?q=${'a'.repeat(100)}`)).toEqual([]);
      expect(await refused(`/search?q=${'a'.repeat(101)}`)).toBe(
        'q must be at most 100 characters',
      );
    });
  });

  describe('GET /accounts/chain-names', () => {
    const names = (addresses: string) =>
      get(`/chain-names?addresses=${encodeURIComponent(addresses)}`);

    it('names every valid address once', async () => {
      await store({ address: alice, chain_name: 'alice.chain' });

      expect(
        await names(` ${alice} , ${bob},${alice},not-an-address, `),
      ).toEqual({ [alice]: 'alice.chain', [bob]: null });
    });

    it('is empty without a valid address', async () => {
      expect(await get('/chain-names')).toEqual({});
      expect(await names(' , ')).toEqual({});
      expect(await names('not-an-address')).toEqual({});
    });

    it('takes 25 addresses and reads 2000 characters', async () => {
      const many = Array.from({ length: 26 }, (_, i) => account(i + 1));

      expect(Object.keys(await names(many.join()))).toEqual(many.slice(0, 25));
      expect(await names(`${','.repeat(2000)}${alice}`)).toEqual({});
    });
  });

  describe('GET /accounts/:address/portfolio', () => {
    const range = (start: string, end: string) =>
      `startDate=${start}&endDate=${end}`;

    it.each([
      ['a day without dates', '', 86_400],
      ['a day with one date', 'startDate=2026-01-01', 86_400],
      ['an hour within a month', range('2026-01-01', '2026-01-31'), 3600],
      ['4 hours from 1 month', range('2026-01-01', '2026-02-01'), 14_400],
      ['4 hours below 3 months', range('2026-01-01', '2026-03-31'), 14_400],
      ['a day from 3 months', range('2026-01-01', '2026-04-01'), 86_400],
      ['a day below 6 months', range('2026-01-01', '2026-06-30'), 86_400],
      ['a week from 6 months', range('2026-01-01', '2026-07-01'), 604_800],
    ])('raises the interval to %s', async (_, query, interval) => {
      for (const path of ['history', 'tokens/history']) {
        const at = async (requested: number) =>
          (
            await get(
              `/${alice}/portfolio/${path}?${query}&interval=${requested}`,
            )
          ).interval;

        expect(await at(60)).toBe(interval);
        expect(await at(interval + 1)).toBe(interval + 1);
      }
    });

    it('serves the history of the requested days, in AE and by day by default', async () => {
      expect(await get(`/${alice}/portfolio/history`)).toEqual({
        address: alice,
        interval: 86_400,
        convertTo: 'ae',
        includePnl: false,
        useRangeBasedPnl: false,
      });
      expect(
        await get(
          `/alice.chain/portfolio/history?${range('2026-01-01', '2026-01-08')}&convertTo=usd`,
        ),
      ).toMatchObject({
        address: 'alice.chain',
        startDate: moment('2026-01-01').toJSON(),
        endDate: moment('2026-01-08').toJSON(),
        interval: 86_400,
        convertTo: 'usd',
      });
    });

    it.each([
      ['pnl', true, false],
      ['pnl-range', true, true],
      ['other, pnl', true, false],
      ['other', false, false],
    ])(
      'adds the profits for include=%s',
      async (include, includePnl, useRangeBasedPnl) => {
        expect(
          await get(`/${alice}/portfolio/history?include=${include}`),
        ).toMatchObject({ includePnl, useRangeBasedPnl });
        expect(
          await get(`/${alice}/portfolio/tokens/history?include=${include}`),
        ).toMatchObject({ includePnl: true, useRangeBasedPnl });
      },
    );

    it('serves the history with the profit of each token', async () => {
      expect(await get(`/${alice}/portfolio/tokens/history`)).toEqual({
        address: alice,
        interval: 86_400,
        convertTo: 'ae',
        includePnl: true,
        useRangeBasedPnl: false,
        includeTokensPnl: true,
      });
      expect(
        await get(
          `/${alice}/portfolio/tokens/history?${range('2026-01-01', '2026-01-08')}&convertTo=eur`,
        ),
      ).toMatchObject({
        startDate: moment('2026-01-01').toJSON(),
        endDate: moment('2026-01-08').toJSON(),
        convertTo: 'eur',
      });
    });

    it('serves the trading statistics of the last 30 days or the requested ones', async () => {
      const now = moment('2026-03-31T12:00:00');
      stopClock(now.toDate());

      expect(await get('/alice.chain/portfolio/stats')).toEqual({
        top_win: {
          address: alice,
          start: moment(now).subtract(30, 'days').toJSON(),
          end: now.toJSON(),
        },
        unrealized_profit: { ae: 1, usd: 2 },
        win_rate: 3,
        avg_duration_seconds: 4,
        total_trades: 5,
        winning_trades: 6,
      });
      expect(
        (
          await get(
            `/${alice}/portfolio/stats?${range('2026-01-01', '2026-01-08')}`,
          )
        ).top_win,
      ).toMatchObject({
        start: moment('2026-01-01').toJSON(),
        end: moment('2026-01-08').toJSON(),
      });
    });

    it('serves the current value, in AE by default', async () => {
      expect(await get(`/${alice}/portfolio/value`)).toEqual({
        address: alice,
        convertTo: 'ae',
      });
      expect(
        await get(`/${alice}/portfolio/value?convertTo=usd`),
      ).toMatchObject({ convertTo: 'usd' });
    });

    it.each(['history', 'tokens/history', 'stats', 'value', 'pnl-chart.svg'])(
      'refuses a malformed address on %s',
      async (path) => {
        expect(await refused(`/alice/portfolio/${path}`)).toBe(
          'address must be a valid account address or .chain name',
        );
      },
    );
  });

  describe('GET /accounts/:address/portfolio/pnl-chart.svg', () => {
    const chart = async (query = '', address = alice) => {
      const { body, headers } = await http(
        `/${address}/portfolio/pnl-chart.svg?${query}`,
      ).expect(200);
      return { svg: body.toString() as string, headers };
    };
    const points = async (query = '') =>
      (await chart(query)).svg.match(/[ML] /g)?.length;

    it('draws a point an hour up to 24 hours and one a day beyond', async () => {
      const from = 'startDate=2026-01-01T00:00:00&endDate=';

      expect(await points(`${from}2026-01-02T00:00:00`)).toBe(25);
      expect(await points(`${from}2026-01-02T01:00:00`)).toBe(2);
      expect(await points(`${from}2026-01-08T00:00:00`)).toBe(8);
    });

    it('draws the last 30 days by default', async () => {
      stopClock('2026-07-31T12:00:00Z');

      expect(await points()).toBe(31);
    });

    it('is a green or red image of 160 by 60, in AE by default', async () => {
      const { svg, headers } = await chart();

      expect(headers).toMatchObject({
        'content-type': 'image/svg+xml',
        'content-disposition': 'inline; filename="pnl-chart.svg"',
      });
      expect(svg).toContain('width="160" height="60"');
      expect(svg).toContain('stroke="#2EB88A"');
      expect(svg).not.toContain('<rect');
      expect((await chart('convertTo=usd')).svg).toContain('stroke="#E14E4E"');
    });

    it('takes a size and a background, and nothing but a colour as one', async () => {
      const { svg } = await chart('width=20&height=10&background=red');
      expect(svg).toContain('<rect width="20" height="10" fill="red" />');

      const unsafe = encodeURIComponent('red"/><script>');
      expect((await chart(`background=${unsafe}`)).svg).not.toContain('script');
    });

    it('is empty without profits', async () => {
      const { svg } = await chart('', bob);

      expect(svg).toContain('<svg');
      expect(svg).not.toContain('<path');
    });
  });

  describe('GET /accounts/:address', () => {
    const named = (chain_name: string | null, age: number) => ({
      address: alice,
      chain_name,
      chain_name_updated_at: new Date(Date.now() - age),
    });
    const storedName = async () =>
      (await accounts().findOneBy({ address: alice }))?.chain_name;

    it('serves the account with its profile and the number of tokens it holds', async () => {
      await store({
        ...named('alice.chain', 0),
        links: { bio: 'Hello', prefaens: 'best.chain' },
      });
      await db.dataSource.getRepository(TokenHolder).insert(
        [
          [alice, '1'],
          [alice, '2'],
          [alice, '0'],
          [bob, '5'],
        ].map(([address, balance], id) => ({
          id: String(id),
          address,
          aex9_address: `ct_${id}`,
          balance: new BigNumber(balance),
        })),
      );

      expect(await get(`/${alice}`)).toMatchObject({
        address: alice,
        chain_name: 'alice.chain',
        profile: { bio: 'Hello' },
        public_name: 'best.chain',
        holdings_count: 2,
      });
      expect(chain.requests).toEqual([]);
    });

    it('brings the totals of a trader up to date', async () => {
      await store({ ...named(null, 0), total_tx_count: 1 });
      await storeTrades(alice, '3', '4');

      expect(await get(`/${alice}`)).toMatchObject({
        total_tx_count: 2,
        total_buy_tx_count: 1,
        total_sell_tx_count: 1,
        total_volume: '7',
      });
    });

    it('serves the stored account when its totals cannot be updated', async () => {
      await store({ ...named(null, 0), total_tx_count: 1 });
      await storeTrades(alice, '3', '4');
      const allow = await refuseWrites(db.dataSource, 'accounts');
      try {
        expect(await get(`/${alice}`)).toMatchObject({ total_tx_count: 1 });
      } finally {
        await allow();
      }
    });

    it('stores an account that only the chain knows', async () => {
      chain.accounts = [alice];

      expect(await get(`/${alice}`)).toMatchObject({
        address: alice,
        chain_name: null,
        holdings_count: 0,
      });
      expect(await accounts().count()).toBe(1);
    });

    it('answers 404 when nobody knows the account or the chain cannot be asked', async () => {
      const message = async () =>
        (await http(`/${alice}`).expect(404)).body.message;

      expect(await message()).toBe('Account not found');
      skipPauses();
      chain.isDown = true;
      expect(await message()).toBe('Account not found');
      expect(await accounts().count()).toBe(0);
      expect(await refused('/alice')).toBe(
        'address must be a valid account address',
      );
    });

    describe('with a chain name older than a day', () => {
      it('looks the name up again and stores it', async () => {
        await store(named('old.chain', DAY + 1000));
        chain.names[alice] = 'new.chain';

        const { chain_name, chain_name_updated_at } = await get(`/${alice}`);

        expect(chain_name).toBe('new.chain');
        expect(Date.now() - Date.parse(chain_name_updated_at)).toBeLessThan(
          DAY,
        );
        await written();
        const stored = await accounts().findOneBy({ address: alice });
        expect(stored.chain_name).toBe('new.chain');
        expect(stored.chain_name_updated_at.toJSON()).toBe(
          chain_name_updated_at,
        );
      });

      it('drops a name that no longer points to the account', async () => {
        await store(named('old.chain', DAY + 1000));

        expect((await get(`/${alice}`)).chain_name).toBeNull();
        await written();
        expect(await storedName()).toBeNull();
      });

      it('keeps the name while the middleware is down', async () => {
        const old = named('old.chain', DAY + 1000);
        await store(old);
        skipPauses();
        chain.isDown = true;

        expect(await get(`/${alice}`)).toMatchObject({
          chain_name: 'old.chain',
          chain_name_updated_at: old.chain_name_updated_at.toJSON(),
        });
        expect(await storedName()).toBe('old.chain');
      });

      it('leaves a younger name alone', async () => {
        await store(named('old.chain', DAY - 60_000));
        chain.names[alice] = 'new.chain';

        expect((await get(`/${alice}`)).chain_name).toBe('old.chain');
        expect(chain.requests).toEqual([]);
      });
    });
  });
});
