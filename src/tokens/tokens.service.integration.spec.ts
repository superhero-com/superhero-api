import 'dotenv/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import BigNumber from 'bignumber.js';
import { DataSource } from 'typeorm';
import { BCL_FUNCTIONS, CURRENCIES } from '@/configs';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { TokenService } from '@/plugins/bcl/services/token.service';
import { TokenHolderService } from '@/plugins/bcl/services/token-holder.service';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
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
import { TokensService } from './tokens.service';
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
    await ds.getRepository(TokenEligibilityCounts).insert(
      ['ct_0', 'ct_c', 'ct_f', 'ct_j'].map((id) => ({
        symbol: `SYM_${id.toUpperCase()}`,
        post_count: 2,
      })),
    );
    await ds.getRepository(TokenTradeEligibilityCounts).insert([
      { sale_address: 'ct_0', trade_count: 3 },
      { sale_address: 'ct_c', trade_count: 3 },
      { sale_address: 'ct_f', trade_count: 2 },
      { sale_address: 'ct_j', trade_count: 3 },
    ]);

    service = newService();
  }, 60_000);

  const newService = () =>
    new TokensService(
      ds.getRepository(Token),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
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
  // Stubs the two sources rather than _loadHoldersData, so the real choice
  // between them decides what gets written. null is a failed contract read.
  const sync = async (contract: string[] | null, mdw: string[] = []) => {
    jest
      .spyOn(service, '_loadHoldersFromContract')
      .mockResolvedValue(contract && contract.map(holder));
    jest
      .spyOn(service, 'loadData')
      .mockResolvedValue({ holders: mdw.map(holder), truncated: false });
    return service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any);
  };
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

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      migrations: [],
      entities: [Token, TokenHolder, TokenBalance],
    });
    ds = db.dataSource;
    await ds.synchronize();
    await ds.getRepository(Token).insert({
      sale_address: 'ct_sale',
      address: 'ct_aex9',
      name: 'BLA',
      symbol: 'BLA',
    });
    service = new TokensService(
      ds.getRepository(Token),
      ds.getRepository(TokenHolder),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest
      .spyOn(service, 'getToken')
      .mockImplementation((address) =>
        ds.getRepository(Token).findOneBy({ sale_address: address }),
      );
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
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  it('rewrites the token row only when the holder count changes', async () => {
    // A stored set, so the holders job clears the refresh mark.
    expect(await sync(['ak_1', 'ak_2'])).toBe('written');
    expect(
      (
        await ds.getRepository(TokenHolder).find({
          where: { aex9_address: 'ct_aex9' },
          order: { id: 'ASC' },
        })
      ).map(({ id }) => id),
    ).toEqual(['ak_1_ct_aex9', 'ak_2_ct_aex9']);
    const written = await tokenRow();
    expect(written.holders_count).toBe(2);

    await sync(['ak_1', 'ak_2']);
    expect(await tokenRow()).toEqual(written);

    await sync(['ak_1', 'ak_2', 'ak_3']);
    const changed = await tokenRow();
    expect(changed.holders_count).toBe(3);
    expect(changed.xmin).not.toBe(written.xmin);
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

      const rows = await ds.query(
        `SELECT id FROM token_holder WHERE aex9_address = 'ct_aex9'`,
      );
      expect(rows).toEqual([{ id: 'ak_3_ct_aex9' }]);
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
    await sync([]);
    jest.spyOn(service, 'loadData').mockImplementationOnce(async () => {
      const snapshot = { holders: [], truncated: false };
      await trade(BCL_FUNCTIONS.buy);
      return snapshot;
    });

    await expect(
      service.loadAndSaveTokenHoldersFromMdw('ct_sale'),
    ).resolves.toBe('retry');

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
