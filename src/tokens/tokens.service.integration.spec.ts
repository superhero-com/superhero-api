import 'dotenv/config';
import { Contract } from '@aeternity/aepp-sdk';
import { Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import BigNumber from 'bignumber.js';
import { DataSource } from 'typeorm';
import { BCL_FUNCTIONS, CURRENCIES } from '@/configs';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { TokenService } from '@/plugins/bcl/services/token.service';
import { TokenHolderService } from '@/plugins/bcl/services/token-holder.service';
import { skipPauses, stopClock, within } from '@/test/harness/clock';
import {
  createIsolatedDatabase,
  holdCommits,
  IsolatedDb,
  refuseWrites,
} from '@/test/harness/db';
import { createFakeTokenChain } from '@/test/harness/fake-token-chain';
import tgrConfig from '@/token-gated-rooms/config/tgr.config';
import { TokenBalance } from '@/token-gated-rooms/entities/token-balance.entity';
import { BalanceIndexerService } from '@/token-gated-rooms/services/balance-indexer.service';
import { Token, UNRANKED_TOKEN_RANK } from './entities/token.entity';
import { TokenHolder } from './entities/token-holders.entity';
import { TokenEligibilityCounts } from './entities/token-eligibility-counts.entity';
import { TokenPerformance } from './entities/token-performance.entity';
import { TokenRank } from './entities/token-rank.entity';
import { TokenTradeEligibilityCounts } from './entities/token-trade-eligibility-counts.entity';
import { TokenFiatRefreshService } from './services/token-fiat-refresh.service';
import { TokensController } from './tokens.controller';
import {
  RetryableTokenHoldersSyncError,
  TokensService,
} from './tokens.service';
import { attachTokenRanks } from './utils/token-rank.util';

const d = process.env.DB_HOST ? describe : describe.skip;

const FACTORY = 'ct_factory';

// [sale_address, holders_count, rank]: three holders_count tie groups and an
// unranked block, inserted out of sale_address order.
const LISTED: [string, number, number][] = [
  ['ct_f', 5, 3],
  ['ct_b', 1, UNRANKED_TOKEN_RANK],
  ['ct_j', 5, 1],
  ['ct_a', 3, UNRANKED_TOKEN_RANK],
  ['ct_h', 1, 4],
  ['ct_c', 5, UNRANKED_TOKEN_RANK],
  ['ct_g', 3, 2],
  ['ct_e', 1, 5],
  ['ct_d', 3, UNRANKED_TOKEN_RANK],
  ['ct_i', 5, 6],
];

d('TokensService.createTokenFromRawTransaction (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let service: TokensService;

  const createTx = (callerId = 'ak_creator') => ({
    hash: 'th_create',
    micro_time: 1793759698409,
    tx: {
      contract_id: FACTORY,
      caller_id: callerId,
      function: 'create_community',
      return_type: 'ok',
      arguments: [{ value: 'word' }, { value: 'BLA' }],
      return: { value: [{ value: 'ct_dao' }, { value: 'ct_sale' }] },
    },
  });
  const tokens = () => ds.getRepository(Token);
  const stored = () => tokens().findOneBy({ sale_address: 'ct_sale' });
  const rowVersion = async () =>
    (
      await ds.query(
        `SELECT xmin::text AS xmin, ctid::text AS ctid
         FROM token WHERE sale_address = 'ct_sale'`,
      )
    )[0];

  beforeAll(async () => {
    db = await createIsolatedDatabase({ migrations: [], entities: [Token] });
    ds = db.dataSource;
    await ds.synchronize();
    service = new TokensService(
      ds.getRepository(Token),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        getCurrentFactory: async () => ({
          address: FACTORY,
          collections: { word: {} },
        }),
      } as any,
      { add: jest.fn() } as any,
      {} as any,
      { mark: jest.fn().mockResolvedValue(1) } as any,
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await tokens().clear();
    await service.createTokenFromRawTransaction(createTx());
    // What the token info and holder syncs fill in afterwards.
    await tokens().update('ct_sale', { address: 'ct_aex9', holders_count: 5 });
  });

  it('leaves a replayed token unwritten when its create data is stored', async () => {
    const synced = await rowVersion();

    // Reported unwritten after a real round trip of created_at, so the daily
    // replay does not mark every token.
    const replayed = await service.storeCreateTransaction(createTx());

    expect(await rowVersion()).toEqual(synced);
    expect(replayed).toMatchObject({
      isNewToken: false,
      written: false,
      token: {
        sale_address: 'ct_sale',
        address: 'ct_aex9',
        holders_count: 5,
        creator_address: 'ak_creator',
        created_at: new Date(1793759698409),
      },
    });
  });

  it('rewrites the creator a replayed create tx changes, keeping the synced fields', async () => {
    await expect(
      service.storeCreateTransaction(createTx('ak_other')),
    ).resolves.toMatchObject({ isNewToken: false, written: true });

    expect(await stored()).toMatchObject({
      address: 'ct_aex9',
      holders_count: 5,
      creator_address: 'ak_other',
    });
  });

  it('restores the create name over the one the token info sync stored', async () => {
    // pull-token-info writes the AEX9 meta info name, which can differ.
    await tokens().update('ct_sale', { name: 'Bla' });

    await expect(
      service.storeCreateTransaction(createTx()),
    ).resolves.toMatchObject({ isNewToken: false, written: true });

    expect(await stored()).toMatchObject({
      name: 'BLA',
      symbol: 'BLA',
      address: 'ct_aex9',
      holders_count: 5,
    });
  });

  it.each([
    ['dao_address', 'other'],
    ['factory_address', 'other'],
    // With another collection it would not be found by its name.
    ['collection', null],
    ['symbol', 'other'],
    ['create_tx_hash', 'other'],
  ] as const)(
    'restores a %s of %s to the one of the create tx',
    async (field, value) => {
      const created = (await stored())[field];
      expect(created).toBeTruthy();
      await tokens().update('ct_sale', { [field]: value });

      await expect(
        service.storeCreateTransaction(createTx()),
      ).resolves.toMatchObject({ isNewToken: false, written: true });

      expect((await stored())[field]).toBe(created);
    },
  );
});

// Factory names are unique per collection only, and "-" is valid in every
// mainnet collection.
d('TokensService same-name tokens across collections (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let service: TokensService;
  let bclPlugin: TokenService;

  const createTx = (
    collection: string,
    sale: string,
    microTime = 1793759698409,
  ) => ({
    hash: `th_${sale}`,
    micro_time: microTime,
    tx: {
      type: 'ContractCallTx',
      contract_id: FACTORY,
      caller_id: 'ak_creator',
      function: 'create_community',
      return_type: 'ok',
      arguments: [{ value: collection }, { value: '-' }],
      return: { value: [{ value: `ct_dao_${sale}` }, { value: sale }] },
    },
  });
  const sales = async () =>
    (
      await ds.getRepository(Token).find({
        order: { sale_address: 'ASC' },
        select: { sale_address: true },
      })
    ).map((token) => token.sale_address);

  /** createToken, with the chain reads it makes answered for `sale`. */
  const createFromChain = (collection: string, sale: string) => {
    jest.spyOn(service, 'getTokenContractsBySaleAddress').mockResolvedValue({
      instance: {
        metaInfo: async () => ({ token: { name: '-', symbol: '-' } }),
      },
    } as any);
    jest
      .spyOn(service as any, 'findFactoryCreateTx')
      .mockResolvedValue(createTx(collection, sale));
    jest.spyOn(service, 'syncTokenPrice').mockResolvedValue(undefined);
    return service.createToken(sale as any, true);
  };

  /** The same create call as the BCL plugin reads it from the Tx table. */
  const createFromPlugin = (collection: string, sale: string) => {
    const { hash, micro_time, tx } = createTx(collection, sale);
    return bclPlugin.createTokenFromRawTransaction({
      hash,
      micro_time: String(micro_time),
      function: tx.function,
      caller_id: tx.caller_id,
      raw: tx,
    } as unknown as Tx);
  };

  beforeAll(async () => {
    db = await createIsolatedDatabase({ migrations: [], entities: [Token] });
    ds = db.dataSource;
    await ds.synchronize();
    const factoryService = {
      getCurrentFactory: async () => ({
        address: FACTORY,
        collections: { words: {}, chinese: {} },
      }),
    } as any;
    service = new TokensService(
      ds.getRepository(Token),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      factoryService,
      { add: jest.fn() } as any,
      {} as any,
      { mark: jest.fn().mockResolvedValue(1) } as any,
    );
    bclPlugin = new TokenService(
      ds.getRepository(Token),
      service,
      factoryService,
      {} as any,
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    jest.restoreAllMocks();
    await ds.getRepository(Token).clear();
  });

  it('keeps the first token when another collection indexes the same name', async () => {
    await service.createTokenFromRawTransaction(createTx('words', 'ct_words'));
    await service.createTokenFromRawTransaction(
      createTx('chinese', 'ct_chinese'),
    );

    expect(await sales()).toEqual(['ct_chinese', 'ct_words']);
  });

  it('replays each create onto its own row once both names exist', async () => {
    await service.createTokenFromRawTransaction(createTx('words', 'ct_words'));
    await service.createTokenFromRawTransaction(
      createTx('chinese', 'ct_chinese'),
    );
    await ds
      .getRepository(Token)
      .update('ct_words', { address: 'ct_aex9_words', holders_count: 3 });

    const replayed = await service.storeCreateTransaction(
      createTx('words', 'ct_words'),
    );

    expect(replayed.token).toMatchObject({
      sale_address: 'ct_words',
      address: 'ct_aex9_words',
      holders_count: 3,
    });
    expect(await sales()).toEqual(['ct_chinese', 'ct_words']);
  });

  it('still replaces a same-collection token left by a forked create', async () => {
    await service.createTokenFromRawTransaction(createTx('words', 'ct_forked'));
    await service.createTokenFromRawTransaction(createTx('words', 'ct_words'));

    expect(await sales()).toEqual(['ct_words']);
  });

  it('keeps the first token when the indexer creates one from chain reads', async () => {
    await createFromChain('words', 'ct_words');
    await createFromChain('chinese', 'ct_chinese');

    expect(await sales()).toEqual(['ct_chinese', 'ct_words']);
    await expect(
      ds.getRepository(Token).findOneBy({ sale_address: 'ct_chinese' }),
    ).resolves.toMatchObject({ collection: 'chinese' });
  });

  it('still lets a chain-read create replace a same-collection or unplaced token', async () => {
    await createFromChain('words', 'ct_forked');
    await ds.getRepository(Token).insert({
      sale_address: 'ct_unplaced',
      name: '-',
      symbol: '-',
    });

    await createFromChain('words', 'ct_words');

    expect(await sales()).toEqual(['ct_words']);
  });

  it.each([
    ['chain reads', () => createFromChain('chinese', 'ct_chinese')],
    [
      'the token sync',
      () => service.storeCreateTransaction(createTx('chinese', 'ct_chinese')),
    ],
    ['the BCL plugin', () => createFromPlugin('chinese', 'ct_chinese')],
  ])(
    'keeps a half-created token through a same-name create by %s',
    async (_label, createOther) => {
      let inserted: () => void;
      let resume: () => void;
      const paused = new Promise<void>((resolve) => (inserted = resolve));
      const resumed = new Promise<void>((resolve) => (resume = resolve));
      // The first step after the insert.
      jest.spyOn(service, 'markForRefresh').mockImplementationOnce(async () => {
        inserted();
        await resumed;
      });

      const first = createFromChain('words', 'ct_words');
      await Promise.race([paused, first]);
      expect(await sales()).toEqual(['ct_words']);
      await createOther();
      resume();

      await expect(first).resolves.toMatchObject({
        sale_address: 'ct_words',
        collection: 'words',
      });
      expect(await sales()).toEqual(['ct_chinese', 'ct_words']);
    },
  );

  describe.each([
    ['lookupToken', (key: string) => service.lookupToken(key, true)],
    ['the BCL plugin lookup', (key: string) => bclPlugin.findByAddress(key)],
  ])('%s with a shared name', (_label, lookup) => {
    const store = async (collection: string, sale: string, micro?: number) => {
      await service.storeCreateTransaction(createTx(collection, sale, micro));
      await ds
        .getRepository(Token)
        .update(sale, { address: sale.replace('ct_', 'ct_aex9_') });
    };
    const found = async (key: string) => (await lookup(key))?.sale_address;

    it('keeps returning the oldest token after a holder count update', async () => {
      await store('words', 'ct_words', 1793759698000);
      await store('chinese', 'ct_chinese', 1793759699000);
      expect(await found('-')).toBe('ct_words');

      // Each update moves the row to the end of the table.
      for (const sale of ['ct_words', 'ct_chinese']) {
        await ds
          .getRepository(Token)
          .increment({ sale_address: sale }, 'holders_count', 1);
        expect(await found('-')).toBe('ct_words');
      }
    });

    it('settles equal creation times by sale address', async () => {
      await store('words', 'ct_words');
      await store('chinese', 'ct_chinese');

      expect(await found('-')).toBe('ct_chinese');
    });

    it('returns each token by its own addresses', async () => {
      await store('words', 'ct_words', 1793759698000);
      await store('chinese', 'ct_chinese', 1793759699000);

      for (const sale of ['ct_words', 'ct_chinese']) {
        expect(await found(sale)).toBe(sale);
        expect(await found(sale.replace('ct_', 'ct_aex9_'))).toBe(sale);
      }
    });
  });
});

d('TokensService.queryTokensWithRanks (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let service: TokensService;

  // TokensController.listAll's base query.
  const listed = () =>
    ds
      .getRepository(Token)
      .createQueryBuilder('token')
      .select('token.*')
      .where('token.unlisted = false');

  const pageThrough = async (orderBy: string, direction: 'ASC' | 'DESC') => {
    const ids: string[] = [];
    for (let page = 1; page <= 3; page++) {
      const { items } = await service.queryTokensWithRanks(
        listed(),
        4,
        page,
        orderBy,
        direction,
      );
      ids.push(...items.map((token) => token.sale_address));
    }
    return ids;
  };

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      migrations: [],
      entities: [
        Token,
        TokenPerformance,
        TokenRank,
        TokenEligibilityCounts,
        TokenTradeEligibilityCounts,
      ],
    });
    ds = db.dataSource;
    await ds.synchronize();
    // Migrated databases still have the retired column until it is dropped.
    await ds.query(
      `ALTER TABLE token ADD COLUMN rank integer NOT NULL DEFAULT ${UNRANKED_TOKEN_RANK}`,
    );

    await ds.getRepository(Token).insert([
      ...LISTED.map(([sale_address, holders_count]) => ({
        sale_address,
        holders_count,
        name: sale_address,
        symbol: `sym_${sale_address}`,
        factory_address: FACTORY,
      })),
      // Would lead every list below if the filter were dropped.
      {
        sale_address: 'ct_0',
        unlisted: true,
        holders_count: 9,
        trending_score: 1,
        name: 'ct_0',
        symbol: 'sym_ct_0',
        factory_address: FACTORY,
      },
    ]);
    const ranked: [string, number][] = [
      ...LISTED.filter(([, , rank]) => rank !== UNRANKED_TOKEN_RANK).map(
        ([sale_address, , rank]): [string, number] => [sale_address, rank],
      ),
      ['ct_0', 0],
    ];
    for (const [sale_address, rank] of ranked) {
      await ds.getRepository(TokenRank).insert({ sale_address, rank });
      // Stale and in the reverse order, so a reader of it would show.
      await ds.query('UPDATE token SET rank = $2 WHERE sale_address = $1', [
        sale_address,
        100 - rank,
      ]);
    }
    await ds.getRepository(Token).update('ct_c', { trending_score: 0.5 });
    await ds.getRepository(Token).update('ct_j', { trending_score: 0.7 });
    await ds.getRepository(TokenPerformance).insert({ sale_address: 'ct_j' });
    // ct_f lacks a trade, ct_g holders and ct_i a post to be trending.
    const activity: [string, number, number][] = [
      ['ct_0', 2, 3],
      ['ct_c', 2, 3],
      ['ct_f', 2, 2],
      ['ct_g', 2, 3],
      ['ct_i', 1, 3],
      ['ct_j', 2, 3],
    ];
    await ds.getRepository(TokenEligibilityCounts).insert(
      activity.map(([id, post_count]) => ({
        symbol: `SYM_${id.toUpperCase()}`,
        post_count,
      })),
    );
    await ds.getRepository(TokenTradeEligibilityCounts).insert(
      activity.map(([sale_address, , trade_count]) => ({
        sale_address,
        trade_count,
      })),
    );

    service = newService();
  }, 60_000);

  const newService = () =>
    new TokensService(
      ds.getRepository(Token),
      {} as any,
      {} as any,
      {} as any,
      ds.getRepository(TokenEligibilityCounts),
      ds.getRepository(TokenTradeEligibilityCounts),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  it('pages through holders_count ties once each, by sale address', async () => {
    expect(await pageThrough('holders_count', 'DESC')).toEqual([
      ...['ct_c', 'ct_f', 'ct_i', 'ct_j'],
      ...['ct_a', 'ct_d', 'ct_g'],
      ...['ct_b', 'ct_e', 'ct_h'],
    ]);
  });

  it('lists by market cap with unranked tokens last, by sale address', async () => {
    expect(await pageThrough('market_cap', 'DESC')).toEqual([
      ...['ct_j', 'ct_g', 'ct_f', 'ct_h', 'ct_e', 'ct_i'],
      ...['ct_a', 'ct_b', 'ct_c', 'ct_d'],
    ]);
  });

  it('lists by treasury', async () => {
    const treasuries: [string, number][] = [
      ['ct_a', 9],
      ['ct_i', 10],
    ];
    for (const [sale, dao_balance] of treasuries) {
      await ds
        .getRepository(Token)
        .update(sale, { dao_balance: new BigNumber(dao_balance) });
    }
    try {
      expect((await pageThrough('treasury', 'DESC')).slice(0, 4)).toEqual([
        'ct_i',
        'ct_a',
        'ct_b',
        'ct_c',
      ]);
    } finally {
      for (const [sale] of treasuries) {
        await ds
          .getRepository(Token)
          .update(sale, { dao_balance: new BigNumber(0) });
      }
    }
  });

  it('returns full token rows with performance where a row exists', async () => {
    const { items } = await service.queryTokensWithRanks(listed(), 2, 1);

    expect(items.map((token) => token.sale_address)).toEqual(['ct_j', 'ct_g']);
    expect(items[0]).toMatchObject({
      name: 'ct_j',
      symbol: 'sym_ct_j',
      holders_count: 5,
      unlisted: false,
      performance: { sale_address: 'ct_j' },
    });
    expect(items[1].performance).toBeNull();
    for (const item of items) {
      expect(item).not.toHaveProperty('holder_trade_version');
      expect(item).not.toHaveProperty('holder_repair_id');
    }
  });

  it('pages through trending ties once each, by sale address', async () => {
    // The controller's fallback when no token passes eligibility: every
    // zero-score token shares created_at, so only sale_address orders them.
    expect(await pageThrough('trending_score', 'DESC')).toEqual([
      ...['ct_j', 'ct_c'],
      ...['ct_a', 'ct_b', 'ct_d', 'ct_e', 'ct_f', 'ct_g', 'ct_h', 'ct_i'],
    ]);
  });

  it('never lists unlisted tokens, even if the caller does not filter them', async () => {
    const { items } = await service.queryTokensWithRanks(
      ds.getRepository(Token).createQueryBuilder('token').select('token.*'),
      20,
      1,
    );

    expect(items.map((token) => token.sale_address)).not.toContain('ct_0');
    expect(items).toHaveLength(LISTED.length);
  });

  it('applies the trending eligibility filter', async () => {
    const result = await service.queryTokensWithRanks(
      service.applyListEligibilityFilters(listed()),
      20,
      1,
      'trending_score',
      'DESC',
    );

    expect(result.items.map((token) => token.sale_address)).toEqual([
      'ct_j',
      'ct_c',
    ]);
    expect(result.meta.totalItems).toBe(2);
  });

  it('explains why a token is not listed as trending', async () => {
    expect(await service.getTrendingEligibilityBreakdown('ct_j')).toMatchObject(
      {
        holders_count: 5,
        post_count: 2,
        trade_count: 3,
        thresholds: { min_holders: 5, min_posts: 2, min_trades: 3 },
        passes: { holders: true, posts: true, trades: true, eligible: true },
      },
    );
    expect(await service.getTrendingEligibilityBreakdown('ct_f')).toMatchObject(
      {
        trade_count: 2,
        passes: { holders: true, posts: true, trades: false, eligible: false },
      },
    );
    await expect(
      service.getTrendingEligibilityBreakdown('ct_unknown'),
    ).rejects.toThrow(NotFoundException);
  });

  it('returns the rank from token_rank, with the sentinel for unranked tokens', async () => {
    const { items } = await service.queryTokensWithRanks(
      listed(),
      20,
      1,
      'holders_count',
      'DESC',
    );

    const rankOf = Object.fromEntries(
      items.map((token) => [token.sale_address, token.rank]),
    );
    expect(rankOf).toEqual(
      Object.fromEntries(
        LISTED.map(([sale_address, , rank]) => [sale_address, rank]),
      ),
    );
    expect(items[0]).not.toHaveProperty('current_rank');
  });

  it('lists by rank in either direction from token_rank', async () => {
    expect(await pageThrough('rank', 'ASC')).toEqual(
      await pageThrough('market_cap', 'DESC'),
    );
    expect(await pageThrough('rank', 'DESC')).toEqual([
      ...['ct_a', 'ct_b', 'ct_c', 'ct_d'],
      ...['ct_i', 'ct_e', 'ct_h', 'ct_f', 'ct_g', 'ct_j'],
    ]);
  });

  describe('reused rank order', () => {
    const page = (
      target: TokensService,
      pageNumber: number,
      direction: 'ASC' | 'DESC',
      reuseRankOrder: boolean,
    ) =>
      target.queryTokensWithRanks(
        listed(),
        4,
        pageNumber,
        'market_cap',
        direction,
        { reuseRankOrder },
      );

    it('serves the same pages as the direct query', async () => {
      const reusing = newService();
      for (const direction of ['ASC', 'DESC'] as const) {
        for (let pageNumber = 1; pageNumber <= 4; pageNumber++) {
          expect(await page(reusing, pageNumber, direction, true)).toEqual(
            await page(service, pageNumber, direction, false),
          );
        }
      }
    });

    it('keeps rows live and never lists a token unlisted since', async () => {
      const reusing = newService();
      await page(reusing, 1, 'DESC', true);
      await ds.query(
        `UPDATE token SET holders_count = 42 WHERE sale_address = 'ct_j'`,
      );
      await ds.query(
        `UPDATE token SET unlisted = true WHERE sale_address = 'ct_g'`,
      );
      try {
        const { items } = await page(reusing, 1, 'DESC', true);

        expect(items.map((token) => token.sale_address)).toEqual([
          'ct_j',
          'ct_f',
          'ct_h',
        ]);
        expect(items[0]).toMatchObject({ holders_count: 42, rank: 1 });
      } finally {
        await ds.query(
          `UPDATE token SET holders_count = 5 WHERE sale_address = 'ct_j'`,
        );
        await ds.query(
          `UPDATE token SET unlisted = false WHERE sale_address = 'ct_g'`,
        );
      }
    });

    describe('after the first token lost its rank', () => {
      let reusing: TokensService;

      const first = async () =>
        (await page(reusing, 1, 'DESC', true)).items[0].sale_address;

      beforeEach(async () => {
        stopClock('2026-12-22T12:00:00Z');
        reusing = newService();
        expect(await first()).toBe('ct_j');
        await ds.getRepository(TokenRank).update('ct_j', { rank: 10 });
      });

      afterEach(async () => {
        jest.useRealTimers();
        await ds.getRepository(TokenRank).update('ct_j', { rank: 1 });
      });

      it('keeps the order for 15 seconds', async () => {
        jest.setSystemTime(Date.now() + 14_999);
        expect(await first()).toBe('ct_j');

        jest.setSystemTime(Date.now() + 1);
        expect(await first()).toBe('ct_g');
      });

      // Filters come from the request, so anyone can add orders.
      it('keeps the orders of the last 64 filters', async () => {
        const filterBy = (factory: number) =>
          reusing.queryTokensWithRanks(
            listed().andWhere('token.factory_address = :factory', { factory }),
            4,
            1,
            'rank',
            'ASC',
            { reuseRankOrder: true },
          );
        for (let factory = 1; factory <= 63; factory++) await filterBy(factory);
        expect(await first()).toBe('ct_j');

        await filterBy(64);

        expect(await first()).toBe('ct_g');
      });
    });

    it('waits for an order another request is loading', async () => {
      const reusing = newService();
      const blocker = ds.createQueryRunner();
      const blocked = async () =>
        (
          await ds.query(
            `SELECT count(*)::int AS count FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          )
        )[0].count;
      const sleep = (ms: number) =>
        new Promise((resolve) => setTimeout(resolve, ms));
      let pages: ReturnType<typeof page>[];
      let loads: number;
      await blocker.startTransaction();
      try {
        await blocker.query('LOCK TABLE token_rank');
        pages = [1, 2, 1].map((pageNumber) =>
          page(reusing, pageNumber, 'DESC', true),
        );
        for (let tries = 0; tries < 300 && !(await blocked()); tries++) {
          await sleep(10);
        }
        await sleep(100);
        loads = await blocked();
      } finally {
        await blocker.commitTransaction();
        await blocker.release();
      }

      expect(loads).toBe(1);
      expect(
        (await Promise.all(pages)).map(({ items }) => items[0].sale_address),
      ).toEqual(['ct_j', 'ct_e', 'ct_j']);
    }, 10_000);

    it('loads the order again after a failure', async () => {
      const reusing = newService();
      await ds.query('ALTER TABLE token_rank RENAME TO token_rank_away');
      try {
        await expect(page(reusing, 1, 'DESC', true)).rejects.toThrow(
          /token_rank/,
        );
      } finally {
        await ds.query('ALTER TABLE token_rank_away RENAME TO token_rank');
      }

      expect((await page(reusing, 1, 'DESC', true)).items).toHaveLength(4);
    });

    it('also serves the pages after the first 1000 tokens', async () => {
      await ds.query(
        `INSERT INTO token (sale_address, name, symbol, factory_address)
         SELECT 'ct_deep' || lpad(id::text, 4, '0'), 'deep', 'deep', 'ct_deep'
         FROM generate_series(1, 1005) id`,
      );
      try {
        const { items, meta } = await newService().queryTokensWithRanks(
          listed().andWhere(`token.factory_address = 'ct_deep'`),
          100,
          11,
          'rank',
          'ASC',
          { reuseRankOrder: true },
        );

        expect(items.map(({ sale_address }) => sale_address)).toEqual(
          [1001, 1002, 1003, 1004, 1005].map((id) => `ct_deep${id}`),
        );
        expect(meta).toMatchObject({ totalItems: 1005, totalPages: 11 });
      } finally {
        await ds.query(`DELETE FROM token WHERE factory_address = 'ct_deep'`);
      }
    });
  });

  it('findByAddress reports the visible rank', async () => {
    expect((await service.findByAddress('ct_g'))?.['rank']).toBe(2);
    // Not placed yet, and unlisted.
    expect((await service.findByAddress('ct_a'))?.['rank']).toBeUndefined();
    expect((await service.findByAddress('ct_0'))?.['rank']).toBeUndefined();
  });

  it('attachTokenRanks sets the rank the old column held', async () => {
    const repository = ds.getRepository(Token);
    const [placed, unplaced, unlisted] = await Promise.all(
      ['ct_g', 'ct_a', 'ct_0'].map((sale_address) =>
        repository.findOneByOrFail({ sale_address }),
      ),
    );
    // A /transactions page repeats a token and can lack one.
    const tokens = [placed, unplaced, unlisted, { ...placed }, null];

    await attachTokenRanks(ds.manager, tokens);

    // An unlisted token keeps its last rank, as the column did.
    expect(tokens.map((token) => (token as any)?.rank)).toEqual([
      2,
      UNRANKED_TOKEN_RANK,
      0,
      2,
      undefined,
    ]);
  });

  describe('rankings', () => {
    const controller = () =>
      new TokensController(
        ds.getRepository(Token),
        {} as any,
        {} as any,
        service,
        {
          getCurrentFactory: async () => ({ address: FACTORY }),
          mapCollectionInfo: () => null,
        } as any,
        {} as any,
        {} as any,
      );
    const ranksAround = async (address: string, limit: number) =>
      (await controller().listTokenRankings(address, 1, limit)).items.map(
        (token: any) => [token.sale_address, token.rank],
      );

    it('centres the window on the token rank from token_rank', async () => {
      expect(await ranksAround('ct_f', 3)).toEqual([
        ['ct_g', 2],
        ['ct_f', 3],
        ['ct_h', 4],
      ]);
    });

    it('fills from above at the bottom of the board, never with unranked tokens', async () => {
      expect(await ranksAround('ct_i', 3)).toEqual([
        ['ct_h', 4],
        ['ct_e', 5],
        ['ct_i', 6],
      ]);
    });

    it('leaves holder sync columns out of neighbour rows', async () => {
      const { items } = await controller().listTokenRankings('ct_f', 1, 3);
      expect(items).toHaveLength(3);
      for (const item of items) {
        expect(item).not.toHaveProperty('holder_trade_version');
        expect(item).not.toHaveProperty('holder_repair_id');
      }
    });

    it('gives a token not placed yet no neighbours', async () => {
      expect(await ranksAround('ct_a', 3)).toEqual([]);
    });
  });

  it('returns the total for a page past the end', async () => {
    const result = await service.queryTokensWithRanks(listed(), 4, 4);

    expect(result.items).toEqual([]);
    expect(result.meta).toEqual({
      currentPage: 4,
      itemCount: 0,
      itemsPerPage: 4,
      totalItems: 10,
      totalPages: 3,
    });
  });
});

d('TokensService.loadAndSaveTokenHoldersFromMdw (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let chain: ReturnType<typeof createFakeTokenChain>;
  let service: TokensService;
  let trades: TokenHolderService;

  const wallet = 'ak_trader';
  const balanceKey = { token_address: 'ct_aex9', holder_address: wallet };
  const trade = async (functionName: string) => {
    const emit = await ds.transaction(async (manager) => {
      const token = await manager.getRepository(Token).findOneByOrFail({
        sale_address: 'ct_sale',
      });
      return trades.updateTokenHolder(
        token,
        {
          function: functionName,
          caller_id: wallet,
          hash: 'th_trade',
          block_height: 42,
        } as Tx,
        new BigNumber(1),
        manager,
      );
    });
    emit?.();
  };

  const holder = (address: string) => ({
    id: `${address}_ct_aex9`,
    aex9_address: 'ct_aex9',
    address,
    balance: new BigNumber(1),
  });
  const load = () => service.loadAndSaveTokenHoldersFromMdw('ct_sale');
  const balances = (addresses: string[]) =>
    Object.fromEntries(addresses.map((address) => [address, 1n]));
  /** Loads these holders; null is a failed contract read. */
  const sync = async (contract: string[] | null, mdw: string[] = []) => {
    chain.sales[0].holders = balances(contract ?? []);
    chain.fail('balances', new Error('Out of gas'), contract ? 0 : Infinity);
    chain.listedHolders = balances(mdw);
    return load();
  };
  const storedHolders = async (aex9_address = 'ct_aex9') =>
    (
      await ds
        .getRepository(TokenHolder)
        .find({ where: { aex9_address }, order: { address: 'ASC' } })
    ).map(({ address }) => address);
  const holderRows = async (aex9Address = 'ct_aex9') =>
    (
      await ds.query(
        `SELECT count(*)::int AS count FROM token_holder WHERE aex9_address = $1`,
        [aex9Address],
      )
    )[0].count;
  const hasStoredHolders = async () =>
    service.hasStoredHolders(
      await ds.getRepository(Token).findOneBy({ sale_address: 'ct_sale' }),
    );
  const tokenRow = async () =>
    (
      await ds.query(
        `SELECT holders_count, xmin::text AS xmin, ctid::text AS ctid
         FROM token WHERE sale_address = 'ct_sale'`,
      )
    )[0];

  const newService = () =>
    new TokensService(
      ds.getRepository(Token),
      ds.getRepository(TokenHolder),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { sdk: chain.sdk } as any,
      {} as any,
      { getPriceData: async (ae: BigNumber) => ({ ae }) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      migrations: [],
      entities: [Token, TokenHolder, TokenBalance],
    });
    ds = db.dataSource;
    await ds.synchronize();
  }, 60_000);

  beforeEach(async () => {
    await ds.query('TRUNCATE token, token_holder, token_balance');
    await ds.getRepository(Token).insert({
      sale_address: 'ct_sale',
      address: 'ct_aex9',
      name: 'BLA',
      symbol: 'BLA',
    });
    chain = createFakeTokenChain(FACTORY);
    chain.addSale('ct_sale', { aex9: 'ct_aex9', name: 'BLA' });
    jest
      .spyOn(Contract, 'initialize')
      .mockImplementation(chain.initialize as any);
    jest.spyOn(globalThis, 'fetch').mockImplementation(chain.fetch);
    service = newService();
    trades = new TokenHolderService(
      ds.getRepository(TokenHolder),
      service,
      new BalanceIndexerService(
        ds.getRepository(Token),
        ds.getRepository(TokenBalance),
        new EventEmitter2(),
        tgrConfig(),
      ),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  it('rewrites the token row only when the holder count changes', async () => {
    // A stored set, so the holders job clears the refresh mark.
    expect(await sync(['ak_1', 'ak_2'])).toBe('written');
    expect(await storedHolders()).toEqual(['ak_1', 'ak_2']);
    const written = await tokenRow();
    expect(written.holders_count).toBe(2);

    await sync(['ak_1', 'ak_2']);
    expect(await tokenRow()).toEqual(written);

    await sync(['ak_1', 'ak_2', 'ak_3']);
    const changed = await tokenRow();
    expect(changed.holders_count).toBe(3);
    expect(changed.xmin).not.toBe(written.xmin);
  });

  it('rewrites only the holders whose balance changed', async () => {
    const versions = async () =>
      Object.fromEntries(
        (
          await ds.query('SELECT address, xmin::text AS xmin FROM token_holder')
        ).map(({ address, xmin }) => [address, xmin]),
      );
    await sync(['ak_1', 'ak_2']);
    const before = await versions();
    chain.sales[0].holders = { ak_1: 1n, ak_2: 2n };

    expect(await load()).toBe('written');

    const after = await versions();
    expect(after.ak_1).toBe(before.ak_1);
    expect(after.ak_2).not.toBe(before.ak_2);
  });

  it('keeps the holder rows when a token with supply reads no holders', async () => {
    await sync(['ak_1', 'ak_2']);
    await ds.query(
      `UPDATE token SET total_supply = 5 WHERE sale_address = 'ct_sale'`,
    );
    try {
      expect(await sync([])).toBeNull();
    } finally {
      await ds.query(
        `UPDATE token SET total_supply = 0 WHERE sale_address = 'ct_sale'`,
      );
    }

    expect(await holderRows()).toBe(2);
    expect(await hasStoredHolders()).toBe(true);
    expect((await tokenRow()).holders_count).toBe(2);
  });

  it('does not count rows a sell left at zero as stored holders', async () => {
    await sync(['ak_1', 'ak_2']);
    await ds.query(
      `UPDATE token_holder SET balance = 0 WHERE aex9_address = 'ct_aex9'`,
    );

    expect(await holderRows()).toBe(2);
    expect(await hasStoredHolders()).toBe(false);
  });

  it('keeps the holder rows when the contract did not confirm an empty read', async () => {
    await sync(['ak_1', 'ak_2']);

    expect(await sync(null)).toBeNull();

    expect(await holderRows()).toBe(2);
  });

  it.each<[string, string[] | null]>([
    ['empty', []],
    ['unreadable', null],
  ])(
    'stores the mdw holders when the contract read is %s',
    async (_case, contract) => {
      await sync(['ak_1', 'ak_2']);

      await sync(contract, ['ak_3']);

      expect(await storedHolders()).toEqual(['ak_3']);
      expect((await tokenRow()).holders_count).toBe(1);
    },
  );

  it("deletes only this token's holder rows once a token with no supply has no holders", async () => {
    await ds.getRepository(TokenHolder).insert({
      ...holder('ak_1'),
      id: 'ak_1_ct_other',
      aex9_address: 'ct_other',
    });
    await sync(['ak_1', 'ak_2']);

    const stored = await sync([]);

    expect(stored).toBe('written');
    expect(await holderRows()).toBe(0);
    expect(await holderRows('ct_other')).toBe(1);
    expect(await hasStoredHolders()).toBe(false);
    expect((await tokenRow()).holders_count).toBe(0);
  });

  it('preserves a live purchase committed after an empty snapshot was read', async () => {
    chain.onHoldersRead = () => trade(BCL_FUNCTIONS.buy);

    expect(await sync([])).toBe('retry');

    const row = await ds
      .getRepository(TokenHolder)
      .findOneByOrFail({ id: holder(wallet).id });
    expect(row.balance.toFixed()).toBe('1000000000000000000');
    expect((await tokenRow()).holders_count).toBe(1);
  });

  it('debits eligibility after a holder sync prunes the final seller', async () => {
    await sync([wallet]);
    await ds
      .getRepository(TokenBalance)
      .upsert(
        { ...balanceKey, balance: new BigNumber('1000000000000000000') },
        ['token_address', 'holder_address'],
      );
    await expect(sync([])).resolves.toBe('written');
    expect(await holderRows()).toBe(0);

    await trade(BCL_FUNCTIONS.sell);

    const balance = await ds
      .getRepository(TokenBalance)
      .findOneByOrFail(balanceKey);
    expect(balance.balance.toFixed()).toBe('0');
    expect(balance.updated_height).toBe(42);
    expect(await holderRows()).toBe(0);
    expect((await tokenRow()).holders_count).toBe(0);
  });

  it.each([
    ['the contract', 0],
    ['the middleware', Infinity],
  ])(
    'stores no address %s lists without a balance',
    async (_from, failures) => {
      const holders = { ak_1: 5n, ak_sold: 0n };
      chain.sales[0].holders = holders;
      chain.listedHolders = holders;
      chain.fail('balances', new Error('Out of gas'), failures);

      expect(await load()).toBe('written');

      expect(await storedHolders()).toEqual(['ak_1']);
      expect((await tokenRow()).holders_count).toBe(1);
    },
  );

  it('writes more holders than fit in one statement', async () => {
    // Four values each, against the 65,535 a statement can bind.
    const holders = Array.from({ length: 17_000 }, (_, id) => `ak_${id}`);

    expect(await sync(holders)).toBe('written');

    expect(await holderRows()).toBe(17_000);
    expect((await tokenRow()).holders_count).toBe(17_000);
  });

  it('keeps the old holders when the new ones cannot be stored', async () => {
    await sync(['ak_1', 'ak_2']);
    const allowWrites = await refuseWrites(ds, 'token_holder');
    try {
      await expect(sync(['ak_3'])).rejects.toThrow('write refused');
    } finally {
      await allowWrites();
    }

    expect(await storedHolders()).toEqual(['ak_1', 'ak_2']);
  });

  it('is left to a sync of the same token already writing', async () => {
    await ds.getRepository(Token).insert({
      sale_address: 'ct_b',
      address: 'ct_aex9_b',
      name: 'B',
      symbol: 'B',
    });
    chain.addSale('ct_b', { holders: balances(['ak_3']) });
    const commits = await holdCommits(ds, 'token_holder');
    const written: ReturnType<typeof load>[] = [];
    try {
      written.push(sync(['ak_1']));
      await commits.reached();

      expect(await within(2_000, load())).toBeNull();
      written.push(service.loadAndSaveTokenHoldersFromMdw('ct_b'));
      await Promise.race([commits.reached(2), written[1]]);
    } finally {
      await commits.release();
    }

    expect(await Promise.all(written)).toEqual(['written', 'written']);
    expect(await storedHolders('ct_aex9_b')).toEqual(['ak_3']);
  }, 10_000);

  it('does not wait for a trade that holds the token', async () => {
    const trading = ds.createQueryRunner();
    await trading.startTransaction();
    try {
      await trading.query('SELECT FROM token FOR NO KEY UPDATE');

      expect(await within(2_000, sync(['ak_1']))).toBe('retry');
    } finally {
      await trading.rollbackTransaction();
      await trading.release();
    }

    expect(await load()).toBe('written');
  }, 10_000);

  it('finds the AEX9 address of a token stored without one', async () => {
    await ds.getRepository(Token).update('ct_sale', { address: null });
    const stored = await ds
      .getRepository(Token)
      .findOneByOrFail({ sale_address: 'ct_sale' });

    expect(await sync(['ak_1'])).toBe('written');

    expect(await storedHolders()).toEqual(['ak_1']);
    expect(await service.hasStoredHolders(stored)).toBe(false);
    expect(await hasStoredHolders()).toBe(true);
  });

  it('skips an address that is not a token', async () => {
    skipPauses();

    expect(await service.loadAndSaveTokenHoldersFromMdw('ct_none')).toBeNull();
  });

  describe('when the contract cannot be read', () => {
    const contractReads = () =>
      chain.reads.filter((read) => read.startsWith('balances')).length;

    it.each<[string, Error | 'hang']>([
      ['runs out of gas', new Error('Out of gas')],
      [
        'aborts',
        Object.assign(new Error('Aborted'), { name: 'NodeInvocationError' }),
      ],
      // The node goes on with it, so another one would only add to its load.
      ['takes too long', 'hang'],
    ])('asks the middleware at once if it %s', async (_case, error) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        TOKEN_CONTRACT_CALL_TIMEOUT_MS: '50',
      });
      service = newService();
      chain.fail('balances', error);
      chain.listedHolders = balances(['ak_1']);
      const pauses = skipPauses();

      expect(await load()).toBe('written');

      expect(await storedHolders()).toEqual(['ak_1']);
      expect(contractReads()).toBe(1);
      expect(pauses).toEqual([]);
    });

    it('asks the middleware if it cannot be loaded', async () => {
      chain.fail('load', new Error('node down'));
      chain.listedHolders = balances(['ak_1']);

      expect(await load()).toBe('written');

      expect(await storedHolders()).toEqual(['ak_1']);
    });

    it('tries twice more on any other failure', async () => {
      chain.fail('balances', new Error('socket hang up'));
      chain.listedHolders = balances(['ak_1']);
      const pauses = skipPauses();

      expect(await load()).toBe('written');

      expect(await storedHolders()).toEqual(['ak_1']);
      expect(contractReads()).toBe(3);
      expect(pauses).toEqual([500, 1_000]);
    });

    it('asks to be repeated while the node lacks the contract', async () => {
      await sync(['ak_1']);
      chain.fail('balances', new Error('contract_does_not_exist'));
      const pauses = skipPauses();

      await expect(load()).rejects.toMatchObject({
        constructor: RetryableTokenHoldersSyncError,
        retryDelayMs: 750,
      });

      expect(pauses).toEqual([750, 1_500, 2_250]);
      expect(await storedHolders()).toEqual(['ak_1']);
    });

    it('can be set how often and how fast to try a contract the node lacks', async () => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        TOKEN_CONTRACT_NOT_PRESENT_MAX_ATTEMPTS: '3',
        TOKEN_CONTRACT_NOT_PRESENT_RETRY_DELAY_MS: '1000',
      });
      service = newService();
      chain.fail('balances', new Error('contract_does_not_exist'));
      const pauses = skipPauses();

      await expect(load()).rejects.toMatchObject({ retryDelayMs: 1_000 });

      expect(pauses).toEqual([1_000, 2_000]);
    });

    it('reads every page of the middleware', async () => {
      chain.holdersPerPage = 2;
      const holders = ['ak_1', 'ak_2', 'ak_3', 'ak_4', 'ak_5'];

      expect(await sync(null, holders)).toBe('written');

      expect(await storedHolders()).toEqual(holders);
    });

    it.each<[string, () => void]>([
      ['fails', () => (chain.outages = [0, 404])],
      ['has no list', () => (chain.editPage = () => ({}))],
      [
        'follows one from another host',
        () =>
          (chain.editPage = (page) => ({
            ...page,
            next: 'https://elsewhere.test/v3/page',
          })),
      ],
      [
        'is one too many',
        () => {
          jest.replaceProperty(process, 'env', {
            ...process.env,
            TOKEN_HOLDERS_MAX_PAGES: '1',
          });
          service = newService();
        },
      ],
    ])('keeps the stored holders if a page %s', async (_case, spoil) => {
      await sync(['ak_1', 'ak_2']);
      chain.holdersPerPage = 1;
      spoil();

      expect(await sync(null, ['ak_1', 'ak_3'])).toBeNull();

      expect(await storedHolders()).toEqual(['ak_1', 'ak_2']);
      expect(chain.requests).not.toContainEqual(
        expect.stringContaining('elsewhere'),
      );
    });
  });
});

d('TokenFiatRefreshService against syncTokenPrice (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let rates: Record<string, number>;

  const setRates = (factor: number) => {
    rates = Object.fromEntries(
      CURRENCIES.map(({ code }, index) => [code, factor * (index + 1)]),
    );
  };
  const aePricingService = {
    getPriceData: async (amount: BigNumber) =>
      Object.fromEntries([
        ['ae', amount],
        ...CURRENCIES.map(({ code }) => [
          code,
          amount.multipliedBy(rates[code]),
        ]),
      ]),
  };
  const fiatText = async (sale: string) =>
    (
      await ds.query(
        `SELECT price_data::text AS price_data,
                sell_price_data::text AS sell_price_data,
                market_cap_data::text AS market_cap_data
         FROM token WHERE sale_address = $1`,
        [sale],
      )
    )[0];

  // A live read, as the contracts return it.
  const tokensService = () => {
    const service = new TokensService(
      ds.getRepository(Token),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { sdk: { getBalance: async () => '1000' } } as any,
      { handleTokenUpdated: jest.fn() } as any,
      aePricingService as any,
      {} as any,
      {} as any,
      {} as any,
      { mark: jest.fn().mockResolvedValue(1) } as any,
    );
    jest.spyOn(service, 'getTokenContracts').mockResolvedValue({
      instance: {
        price: async () => '0.000000063',
        sellReturn: async () => '0.0000000598',
        metaInfo: async () => ({
          token: { name: 'BLA', symbol: 'BLA', address: 'ct_aex9' },
          beneficiary: 'ak_dao',
          owner: 'ak_dao',
          bondingCurve: 'ct_curve',
        }),
      },
      tokenContractInstance: {
        total_supply: async () => ({
          decodedResult: 1234567890123456789012345n,
        }),
        $options: { address: 'ct_aex9' },
      },
    } as any);
    return service;
  };
  const syncTokenPrice = async (sale: string) =>
    expect(
      tokensService().syncTokenPrice(
        await ds.getRepository(Token).findOneByOrFail({ sale_address: sale }),
      ),
    ).resolves.toMatchObject({ failedReads: [] });

  beforeAll(async () => {
    db = await createIsolatedDatabase({ migrations: [], entities: [Token] });
    ds = db.dataSource;
    await ds.synchronize();
    for (const sale of ['ct_job', 'ct_sweep']) {
      await ds.getRepository(Token).insert({
        sale_address: sale,
        name: sale,
        symbol: sale,
      });
    }
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  it('stores the same fiat text a full re-read stores at the same rates', async () => {
    // Yesterday's full re-read stored the amounts the fiat pass starts from.
    setRates(0.01);
    await syncTokenPrice('ct_job');
    setRates(0.0123);
    await syncTokenPrice('ct_sweep');
    // Read now: the fiat pass rewrites ct_sweep too.
    const fullReadText = await fiatText('ct_sweep');
    expect(await fiatText('ct_job')).not.toEqual(fullReadText);

    await expect(
      new TokenFiatRefreshService(
        ds.getRepository(Token),
        aePricingService as any,
        {
          handleTokenUpdated: jest.fn(),
        } as any,
      ).refreshAll(0),
    ).resolves.toEqual({ written: 2, skipped: 0, stoppedEarly: false });

    const job = await fiatText('ct_job');
    // BigNumber's exponent and long-decimal forms both survive the round trip.
    expect(job.price_data).toContain('"ae":"6.3e-8"');
    expect(job.market_cap_data).toContain('"ae":"77777777077777777.707777735"');
    expect(job).toEqual(fullReadText);
  });
});
