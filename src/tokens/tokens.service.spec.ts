import { Contract } from '@aeternity/aepp-sdk';
import { NotFoundException } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import {
  TOKEN_LIST_ELIGIBILITY_CONFIG,
  TRENDING_SCORE_CONFIG,
} from '@/configs/constants';
import { ACTIVE_NETWORK } from '@/configs/network';
import {
  RetryableTokenHoldersSyncError,
  TokensService,
} from './tokens.service';
import { fetchJson, FetchJsonHttpError } from '@/utils/common';
import { BondingCurveTokenSale, initTokenSale } from 'bctsl-sdk';
import { Equal, IsNull, Not, Or } from 'typeorm';
import { Token } from './entities/token.entity';

jest.mock('@/utils/common', () => {
  const actual = jest.requireActual('@/utils/common');
  return {
    ...actual,
    fetchJson: jest.fn(),
  };
});

// Inherit, don't spread: the SDK requires its own index mid-load, re-entering
// this factory, so a copy would lack TokenSale.price's helpers. Define rather
// than assign, as the inherited export is a getter.
jest.mock('bctsl-sdk', () =>
  Object.create(jest.requireActual('bctsl-sdk'), {
    initTokenSale: { value: jest.fn() },
  }),
);

describe('TokensService', () => {
  let service: TokensService;
  let tokensRepository: any;
  let transactionsRepository: any;
  let postsRepository: any;
  let tokenEligibilityCountsRepository: any;
  let tokenTradeEligibilityCountsRepository: any;
  let communityFactoryService: any;
  let pullTokenInfoQueue: any;
  let updateTrendingScoresQueue: any;
  let tokenRefreshState: any;

  beforeEach(() => {
    (fetchJson as jest.Mock).mockReset();
    tokensRepository = {
      createQueryBuilder: jest.fn(),
      update: jest.fn(),
      query: jest.fn(),
      upsert: jest.fn(),
      save: jest.fn(),
      delete: jest.fn(),
      findOneBy: jest.fn(),
      findOne: jest.fn().mockResolvedValue({
        holder_trade_version: '0',
        total_supply: new BigNumber(0),
      }),
    };
    transactionsRepository = {
      query: jest.fn(),
    };
    postsRepository = {
      query: jest.fn(),
    };
    tokenEligibilityCountsRepository = {
      findOne: jest.fn(),
    };
    tokenTradeEligibilityCountsRepository = {
      findOne: jest.fn(),
    };
    communityFactoryService = {
      getCurrentFactory: jest.fn(),
    };
    pullTokenInfoQueue = {
      add: jest.fn(),
    };
    updateTrendingScoresQueue = {
      add: jest.fn(),
    };
    tokenRefreshState = {
      mark: jest.fn().mockResolvedValue(1),
    };

    service = new TokensService(
      tokensRepository as any,
      {} as any,
      transactionsRepository as any,
      postsRepository as any,
      tokenEligibilityCountsRepository as any,
      tokenTradeEligibilityCountsRepository as any,
      {} as any,
      {} as any,
      {} as any,
      communityFactoryService as any,
      pullTokenInfoQueue as any,
      updateTrendingScoresQueue as any,
      tokenRefreshState as any,
    );
  });

  it('calculates zero score cleanly when all signals are zero', async () => {
    transactionsRepository.query.mockResolvedValue([
      {
        active_wallets: '0',
        buy_count: '0',
        sell_count: '0',
        volume_ae: '0',
        last_trade_at: null,
      },
    ]);
    postsRepository.query.mockResolvedValue([
      {
        mention_posts: '0',
        mention_comments: '0',
        unique_authors: '0',
        tips_count: '0',
        tips_amount_ae: '0',
        reads: '0',
        last_social_activity_at: null,
      },
    ]);

    const metrics = await service.calculateTokenTrendingMetrics({
      sale_address: 'ct_sale',
      symbol: 'TEST',
    } as any);

    expect(metrics.component_scores.pre_decay).toBe(0);
    expect(metrics.decay_multiplier).toBe(0);
    expect(metrics.trending_score.result).toBe(0);
    expect(metrics.age_hours_since_last_activity).toBe(
      TRENDING_SCORE_CONFIG.WINDOW_HOURS,
    );
  });

  it('uses the latest social activity timestamp for decay', async () => {
    const olderTrade = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
    const newerSocial = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    transactionsRepository.query.mockResolvedValue([
      {
        active_wallets: '3',
        buy_count: '2',
        sell_count: '1',
        volume_ae: '20',
        last_trade_at: olderTrade,
      },
    ]);
    postsRepository.query.mockResolvedValue([
      {
        mention_posts: '2',
        mention_comments: '1',
        unique_authors: '2',
        tips_count: '1',
        tips_amount_ae: '5',
        reads: '10',
        last_social_activity_at: newerSocial,
      },
    ]);

    const metrics = await service.calculateTokenTrendingMetrics({
      sale_address: 'ct_sale',
      symbol: 'TEST',
    } as any);

    expect(metrics.last_activity_at?.toISOString()).toBe(newerSocial);
    expect(metrics.age_hours_since_last_activity).toBeLessThan(2);
    expect(metrics.trending_score.result).toBeGreaterThan(0);
  });

  it('excludes self-tips from token social tip inputs', async () => {
    transactionsRepository.query.mockResolvedValue([
      {
        active_wallets: '0',
        buy_count: '0',
        sell_count: '0',
        volume_ae: '0',
        last_trade_at: null,
      },
    ]);
    postsRepository.query.mockResolvedValue([
      {
        mention_posts: '0',
        mention_comments: '0',
        unique_authors: '0',
        tips_count: '0',
        tips_amount_ae: '0',
        reads: '0',
        last_social_activity_at: null,
      },
    ]);

    await service.calculateTokenTrendingMetrics({
      sale_address: 'ct_sale',
      symbol: 'TEST',
    } as any);

    const [socialQuery] = postsRepository.query.mock.calls[0];

    expect(socialQuery).toContain(
      'INNER JOIN posts tipped_post ON tipped_post.id = tip.post_id',
    );
    expect(
      (
        socialQuery.match(
          /tip\.sender_address != tipped_post\.sender_address/g,
        ) || []
      ).length,
    ).toBe(3);
  });

  it('throws a not found error when updating a missing token', async () => {
    await expect(
      service.updateTokenTrendingScore(null as any),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('persists zero when the calculated score is non-finite', async () => {
    jest.spyOn(service, 'calculateTokenTrendingMetrics').mockResolvedValue({
      trending_score: {
        result: Number.NaN,
      },
    } as any);

    const result = await service.updateTokenTrendingScore({
      sale_address: 'ct_sale',
      symbol: 'TEST',
    } as any);

    expect(tokensRepository.update).toHaveBeenCalledWith('ct_sale', {
      trending_score: 0,
      trending_score_update_at: expect.any(Date),
    });
    expect(result.token.trending_score).toBe(0);
  });

  it('normalizes symbols before refreshing scores by symbol', async () => {
    const getMany = jest.fn().mockResolvedValue([{ sale_address: 'ct_sale' }]);
    const andWhere = jest.fn().mockReturnValue({ getMany });
    tokensRepository.createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnValue({
        andWhere,
      }),
    });
    jest
      .spyOn(service, 'updateMultipleTokensTrendingScores')
      .mockResolvedValue(undefined);

    await service.updateTrendingScoresForSymbols([
      ' test ',
      'TEST',
      '',
      'alpha',
    ]);

    expect(andWhere).toHaveBeenCalledWith(
      'UPPER(token.symbol) IN (:...symbols)',
      {
        symbols: ['TEST', 'ALPHA'],
      },
    );
    expect(service.updateMultipleTokensTrendingScores).toHaveBeenCalledWith([
      { sale_address: 'ct_sale' },
    ]);
  });

  it('limits concurrent batch updates', async () => {
    let active = 0;
    let maxActive = 0;

    jest
      .spyOn(service, 'updateTokenTrendingScore')
      .mockImplementation(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return {
          metrics: {} as any,
          token: {} as any,
        };
      });

    await service.updateMultipleTokensTrendingScores(
      Array.from({ length: 20 }, (_, index) => ({
        sale_address: `ct_${index}`,
      })) as any,
    );

    expect(maxActive).toBeLessThanOrEqual(
      TRENDING_SCORE_CONFIG.MAX_CONCURRENT_UPDATES,
    );
  });

  it('applies token list eligibility thresholds to the query builder', () => {
    const leftJoin = jest.fn().mockReturnThis();
    const andWhere = jest.fn().mockReturnThis();
    const queryBuilder = { leftJoin, andWhere } as any;

    const result = service.applyListEligibilityFilters(queryBuilder);
    const [postCountsSql, postCountsAlias, postCountsCondition] =
      leftJoin.mock.calls[0];
    const [tradeCountsSql, tradeCountsAlias, tradeCountsCondition] =
      leftJoin.mock.calls[1];
    const [eligibilitySql, eligibilityParams] = andWhere.mock.calls[0];

    expect(result).toBe(queryBuilder);
    expect(leftJoin).toHaveBeenCalledTimes(2);
    expect(postCountsAlias).toBe('eligibility_post_counts');
    expect(postCountsSql.name).toBe('TokenEligibilityCounts');
    expect(postCountsCondition).toBe(
      'eligibility_post_counts.symbol = UPPER(token.symbol)',
    );
    expect(tradeCountsAlias).toBe('eligibility_trade_counts');
    expect(tradeCountsSql.name).toBe('TokenTradeEligibilityCounts');
    expect(tradeCountsCondition).toBe(
      'eligibility_trade_counts.sale_address = token.sale_address',
    );
    expect(eligibilitySql).toContain(
      'token.holders_count >= :eligibilityMinHolders',
    );
    expect(eligibilitySql).toContain(
      'COALESCE(eligibility_post_counts.post_count, 0) >= :eligibilityMinPosts',
    );
    expect(eligibilitySql).toContain(
      'COALESCE(eligibility_trade_counts.trade_count, 0) >= :eligibilityMinTrades',
    );
    expect(eligibilitySql).not.toContain('SELECT COUNT(*)');
    expect(eligibilityParams).toEqual(
      expect.objectContaining({
        eligibilityMinHolders: TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_HOLDERS,
        eligibilityMinPosts:
          TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_TOKEN_POSTS_ALL_TIME,
        eligibilityMinTrades: TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_TRADES_ALL_TIME,
      }),
    );
  });

  describe('reused rank order', () => {
    const IDS = ['ct_1', 'ct_2', 'ct_3', 'ct_4', 'ct_5'];
    const listed = (params: any[] = []) =>
      ({
        getQueryAndParameters: () => [
          'SELECT token.* FROM token WHERE token.unlisted = false',
          params,
        ],
      }) as any;
    const loads = () =>
      tokensRepository.query.mock.calls.filter(([sql]) =>
        sql.includes('ARRAY('),
      );
    const list = (page = 1, params: any[] = []) =>
      service.queryTokensWithRanks(
        listed(params),
        2,
        page,
        'market_cap',
        'DESC',
        {
          reuseRankOrder: true,
        },
      );

    beforeEach(() => {
      tokensRepository.query.mockImplementation(
        async (sql: string, args: any[]) => {
          if (sql.includes('ARRAY(')) {
            return [{ total_items: IDS.length, ids: IDS }];
          }
          if (sql.includes('unnest(')) {
            // `rank` is the retired token.rank column, still present.
            return args[0].map((sale_address: string) => ({
              sale_address,
              rank: 999,
              current_rank: IDS.indexOf(sale_address) + 1,
            }));
          }
          return [];
        },
      );
    });

    afterEach(() => jest.restoreAllMocks());

    it('serves every page from one order load, with live rows', async () => {
      const first = await list(1);
      const second = await list(2);

      expect(loads()).toHaveLength(1);
      expect(first.items).toEqual([
        { sale_address: 'ct_1', rank: 1 },
        { sale_address: 'ct_2', rank: 2 },
      ]);
      expect(second.items.map((token) => token.sale_address)).toEqual([
        'ct_3',
        'ct_4',
      ]);
      expect(second.meta).toEqual({
        currentPage: 2,
        itemCount: 2,
        itemsPerPage: 2,
        totalItems: 5,
        totalPages: 3,
      });
      // market_cap DESC is rank ASC.
      expect(loads()[0][0]).toContain('ORDER BY filtered_tokens.rank ASC');
    });

    it('loads the order again after 15 seconds', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      await list();
      now.mockReturnValue(1_014_000);
      await list();
      expect(loads()).toHaveLength(1);

      now.mockReturnValue(1_016_000);
      await list();
      expect(loads()).toHaveLength(2);
    });

    it('shares a load that is still running', async () => {
      await Promise.all([list(1), list(2), list(3)]);

      expect(loads()).toHaveLength(1);
    });

    it('forgets a failed load so the next request retries', async () => {
      const query = tokensRepository.query.getMockImplementation();
      tokensRepository.query.mockRejectedValueOnce(new Error('db down'));

      await expect(list()).rejects.toThrow('db down');
      tokensRepository.query.mockImplementation(query);
      await expect(list()).resolves.toBeDefined();
      expect(loads()).toHaveLength(2);
    });

    it('keeps at most 64 orders, dropping the oldest', async () => {
      for (let i = 0; i <= 64; i++) {
        await list(1, [`ct_factory_${i}`]);
      }
      expect(loads()).toHaveLength(65);

      await list(1, ['ct_factory_64']);
      expect(loads()).toHaveLength(65);
      await list(1, ['ct_factory_0']);
      expect(loads()).toHaveLength(66);
    });

    it('queries directly for other orders, deep pages and per-viewer lists', async () => {
      await service.queryTokensWithRanks(listed(), 2, 1, 'created_at', 'DESC', {
        reuseRankOrder: true,
      });
      await service.queryTokensWithRanks(listed(), 20, 51, 'rank', 'ASC', {
        reuseRankOrder: true,
      });
      await service.queryTokensWithRanks(listed(), 2, 1, 'rank', 'ASC');

      expect(loads()).toHaveLength(0);
    });
  });

  it('executes a single query for ranked token pages and preserves pagination metadata', async () => {
    const queryBuilder = {
      getQueryAndParameters: jest
        .fn()
        .mockReturnValue([
          'SELECT token.* FROM token WHERE token.unlisted = false AND token.name ILIKE $1',
          ['%alpha%'],
        ]),
    } as any;

    tokensRepository.query.mockResolvedValue([
      // `rank` is the retired token.rank column, still present until dropped.
      {
        sale_address: 'ct_1',
        name: 'Alpha',
        rank: 9,
        current_rank: 1,
        total_items: 2,
      },
      {
        sale_address: 'ct_2',
        name: 'Beta',
        rank: 9,
        current_rank: 2,
        total_items: 2,
      },
    ]);

    const result = await service.queryTokensWithRanks(
      queryBuilder,
      2,
      1,
      'market_cap',
      'DESC',
    );

    expect(tokensRepository.query).toHaveBeenCalledTimes(1);
    const [sql, params] = tokensRepository.query.mock.calls[0];
    expect(sql).toContain('WITH filtered_tokens AS MATERIALIZED');
    expect(sql).toContain(
      'SELECT filtered.sale_address, COALESCE(token_rank.rank, 2147483647) AS rank',
    );
    expect(sql).toContain(
      'LEFT JOIN token_rank ON token_rank.sale_address = filtered.sale_address',
    );
    expect(sql).toContain('ORDER BY paged_tokens.current_rank ASC');
    expect(sql).not.toContain('all_ranked_tokens');
    expect(sql).toContain('filtered_count AS');
    expect(sql).toContain('RIGHT JOIN filtered_count ON TRUE');
    expect(params).toEqual(['%alpha%', 2, 0]);
    expect(result).toEqual({
      items: [
        { sale_address: 'ct_1', name: 'Alpha', rank: 1 },
        { sale_address: 'ct_2', name: 'Beta', rank: 2 },
      ],
      meta: {
        currentPage: 1,
        itemCount: 2,
        itemsPerPage: 2,
        totalItems: 2,
        totalPages: 1,
      },
    });
  });

  it('orders ranked token pages by treasury using dao balance, then sale address', async () => {
    const queryBuilder = {
      getQueryAndParameters: jest
        .fn()
        .mockReturnValue([
          'SELECT token.* FROM token WHERE token.unlisted = false',
          [],
        ]),
    } as any;

    tokensRepository.query.mockResolvedValue([]);

    await service.queryTokensWithRanks(queryBuilder, 20, 1, 'treasury', 'DESC');

    const [sql] = tokensRepository.query.mock.calls[0];
    expect(sql).toContain('SELECT filtered.sale_address, filtered.dao_balance');
    expect(sql).toContain(
      'ORDER BY filtered_tokens.dao_balance DESC, filtered_tokens.sale_address ASC',
    );
    expect(sql).toContain(
      'ORDER BY paged_tokens.dao_balance DESC, paged_tokens.sale_address ASC',
    );
  });

  it('breaks trending ties by sale address after created_at', async () => {
    const queryBuilder = {
      getQueryAndParameters: jest
        .fn()
        .mockReturnValue([
          'SELECT token.* FROM token WHERE token.unlisted = false',
          [],
        ]),
    } as any;

    tokensRepository.query.mockResolvedValue([]);

    await service.queryTokensWithRanks(
      queryBuilder,
      20,
      1,
      'trending_score',
      'DESC',
    );

    const [sql] = tokensRepository.query.mock.calls[0];
    expect(sql).toContain(
      'SELECT filtered.sale_address, filtered.trending_score, filtered.created_at',
    );
    expect(sql.replace(/\s+/g, ' ')).toContain(
      'paged_tokens.created_at DESC, paged_tokens.sale_address ASC',
    );
  });

  it('returns empty items with the correct total when a ranked page is out of range', async () => {
    const queryBuilder = {
      getQueryAndParameters: jest
        .fn()
        .mockReturnValue([
          'SELECT token.* FROM token WHERE token.unlisted = false',
          [],
        ]),
    } as any;

    tokensRepository.query.mockResolvedValue([
      { sale_address: null, total_items: 7 },
    ]);

    const result = await service.queryTokensWithRanks(
      queryBuilder,
      5,
      3,
      'rank',
      'ASC',
    );

    expect(tokensRepository.query).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      items: [],
      meta: {
        currentPage: 3,
        itemCount: 0,
        itemsPerPage: 5,
        totalItems: 7,
        totalPages: 2,
      },
    });
  });

  it('returns a trending eligibility breakdown for a token', async () => {
    jest.spyOn(service, 'findByAddress').mockResolvedValue({
      sale_address: 'ct_sale',
      symbol: 'TEST',
      holders_count: 6,
    } as any);
    tokenEligibilityCountsRepository.findOne.mockResolvedValue({
      post_count: 3,
      stored_post_count: 1,
      content_post_count: 2,
    });
    tokenTradeEligibilityCountsRepository.findOne.mockResolvedValue({
      trade_count: 4,
    });

    const breakdown = await service.getTrendingEligibilityBreakdown('ct_sale');

    expect(tokenEligibilityCountsRepository.findOne).toHaveBeenCalledWith({
      where: { symbol: 'TEST' },
    });
    expect(tokenTradeEligibilityCountsRepository.findOne).toHaveBeenCalledWith({
      where: { sale_address: 'ct_sale' },
    });
    expect(breakdown).toEqual({
      sale_address: 'ct_sale',
      symbol: 'TEST',
      holders_count: 6,
      post_count: 3,
      stored_post_count: 1,
      content_post_count: 2,
      trade_count: 4,
      thresholds: {
        min_holders: TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_HOLDERS,
        min_posts: TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_TOKEN_POSTS_ALL_TIME,
        min_trades: TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_TRADES_ALL_TIME,
      },
      passes: {
        holders: true,
        posts: true,
        trades: true,
        eligible: true,
      },
    });
  });

  it('falls back cleanly when sale contract lookup returns undefined', async () => {
    jest
      .spyOn(service, 'getTokenContractsBySaleAddress')
      .mockResolvedValue(undefined);

    const holders = await service._loadHoldersFromContract(
      {
        sale_address: 'ct_missing',
      } as any,
      'ct_aex9',
    );

    expect(holders).toBeNull();
    expect(service.getTokenContractsBySaleAddress).toHaveBeenCalledTimes(1);
  });

  // An empty array, not null: the read succeeded, so it may prune.
  it('reads a balances map holding only zero entries as no holders', async () => {
    const balances = jest
      .fn()
      .mockResolvedValue({ decodedResult: new Map([['ak_sold', 0n]]) });
    jest
      .spyOn(service, 'getTokenContractsBySaleAddress')
      .mockResolvedValue({ tokenContractInstance: { balances } } as any);

    await expect(
      service._loadHoldersFromContract(
        { sale_address: 'ct_sold' } as any,
        'ct_aex9',
      ),
    ).resolves.toEqual([]);
  });

  it('reuses configured contract-not-present retry settings for holder sync retries', async () => {
    (service as any).contractNotPresentMaxAttempts = 2;
    (service as any).contractNotPresentRetryDelayMs = 1234;

    jest
      .spyOn(service, 'getTokenContractsBySaleAddress')
      .mockRejectedValue(new Error('contract_does_not_exist'));
    jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);

    await expect(
      service._loadHoldersFromContract(
        {
          sale_address: 'ct_missing',
        } as any,
        'ct_aex9',
      ),
    ).rejects.toMatchObject<Partial<RetryableTokenHoldersSyncError>>({
      retryDelayMs: 1234,
    });

    expect(service.getTokenContractsBySaleAddress).toHaveBeenCalledTimes(2);
    expect((service as any).sleep).toHaveBeenCalledWith(1234);
  });

  it('keeps generic holder sync failures at three attempts when contract-not-ready retries are lower', async () => {
    (service as any).contractNotPresentMaxAttempts = 2;

    jest
      .spyOn(service, 'getTokenContractsBySaleAddress')
      .mockRejectedValue(new Error('socket hang up'));
    jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);

    await expect(
      service._loadHoldersFromContract(
        {
          sale_address: 'ct_flaky',
        } as any,
        'ct_aex9',
      ),
    ).resolves.toBeNull();

    expect(service.getTokenContractsBySaleAddress).toHaveBeenCalledTimes(3);
    expect((service as any).sleep).toHaveBeenNthCalledWith(1, 500);
    expect((service as any).sleep).toHaveBeenNthCalledWith(2, 1000);
  });

  it('falls back to the middleware after one timed-out balances() dry-run', async () => {
    jest.useFakeTimers();
    (service as any).contractCallTimeoutMs = 50;
    const balances = jest.fn(() => new Promise(() => {}));
    jest
      .spyOn(service, 'getTokenContractsBySaleAddress')
      .mockResolvedValue({ tokenContractInstance: { balances } } as any);

    const holders = service._loadHoldersFromContract(
      { sale_address: 'ct_slow' } as any,
      'ct_aex9',
    );
    await jest.advanceTimersByTimeAsync(50);

    await expect(holders).resolves.toBeNull();
    expect(balances).toHaveBeenCalledTimes(1);
    jest.useRealTimers();
  });

  // Null, not []: the read saw no balances, so it must not prune.
  it('falls back to the middleware without retrying when balances() runs out of gas', async () => {
    const balances = jest.fn().mockRejectedValue(new Error('Out of gas'));
    jest
      .spyOn(service, 'getTokenContractsBySaleAddress')
      .mockResolvedValue({ tokenContractInstance: { balances } } as any);
    const sleep = jest
      .spyOn(service as any, 'sleep')
      .mockResolvedValue(undefined);

    await expect(
      service._loadHoldersFromContract(
        { sale_address: 'ct_big' } as any,
        'ct_aex9',
      ),
    ).resolves.toBeNull();

    expect(balances).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  // The holder write opens with a per-token advisory try-lock, so the prune is
  // no longer the first statement on the transaction. Match on the statement
  // rather than its position, so adding another one cannot silently retarget
  // these assertions.
  const holderSyncQuery = (locked = true): jest.Mock =>
    jest.fn((sql: string) =>
      Promise.resolve(
        sql.includes('pg_try_advisory_xact_lock') ? [{ locked }] : undefined,
      ),
    );
  const pruneIndexOf = (query: jest.Mock): number =>
    query.mock.calls.findIndex((call: any[]) =>
      String(call[0]).includes('DELETE FROM token_holder'),
    );

  const holderSyncRepository = (holderRepository: object) =>
    jest.fn((entity) =>
      entity === Token ? tokensRepository : holderRepository,
    );

  it('syncs holders by upserting then pruning inside one transaction', async () => {
    const upsertRepository = { upsert: jest.fn() };
    const manager = {
      getRepository: holderSyncRepository(upsertRepository),
      query: holderSyncQuery(),
    };
    const holdersRepository = {
      manager: { transaction: jest.fn(async (cb: any) => cb(manager)) },
      delete: jest.fn(),
    };
    (service as any).tokenHoldersRepository = holdersRepository;
    jest.spyOn(service, 'getToken').mockResolvedValue({
      address: 'ct_aex9',
      sale_address: 'ct_sale',
    } as any);
    jest.spyOn(service, '_loadHoldersData').mockResolvedValue({
      holders: [{ id: 'h1' }, { id: 'h2' }],
      truncated: false,
    } as any);

    // A stored sync lets the holders job clear the refresh mark.
    await expect(
      service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any),
    ).resolves.toBe('written');

    // The whole holder set must never be deleted and re-inserted: that rewrote
    // every row on every sync and left readers seeing zero holders in between.
    expect(holdersRepository.delete).not.toHaveBeenCalled();
    expect(holdersRepository.manager.transaction).toHaveBeenCalledTimes(1);
    expect(upsertRepository.upsert).toHaveBeenCalledTimes(1);

    const pruneIndex = pruneIndexOf(manager.query);
    const [sql, params] = manager.query.mock.calls[pruneIndex];
    expect(sql).toContain('DELETE FROM token_holder');
    expect(sql).toContain('aex9_address = $1');
    expect(sql).toContain('id <> ALL($2::text[])');
    expect(params).toEqual(['ct_aex9', ['h1', 'h2']]);
    // Upsert first, so the set is never smaller than it should be.
    expect(upsertRepository.upsert.mock.invocationCallOrder[0]).toBeLessThan(
      manager.query.mock.invocationCallOrder[pruneIndex],
    );
    // ...and the lock before either, or neither is protected.
    expect(manager.query.mock.calls[0][0]).toContain(
      'pg_try_advisory_xact_lock',
    );
    expect(manager.query.mock.invocationCallOrder[0]).toBeLessThan(
      upsertRepository.upsert.mock.invocationCallOrder[0],
    );
    // Guarded, so an unchanged count does not rewrite the token row.
    const [criteria, values] = tokensRepository.update.mock.calls[0];
    expect(values).toEqual({ holders_count: 2 });
    expect(criteria.sale_address).toBe('ct_sale');
    expect(criteria.holders_count.getSql('holders_count')).toBe(
      'holders_count IS DISTINCT FROM :holdersCount',
    );
    expect(criteria.holders_count.objectLiteralParameters).toEqual({
      holdersCount: 2,
    });
  });

  it('prunes every stored row when a token with no supply has no holders', async () => {
    const upsertRepository = { upsert: jest.fn() };
    const manager = {
      getRepository: holderSyncRepository(upsertRepository),
      query: holderSyncQuery(),
    };
    const holdersRepository = {
      manager: { transaction: jest.fn(async (cb: any) => cb(manager)) },
      delete: jest.fn(),
    };
    (service as any).tokenHoldersRepository = holdersRepository;
    jest.spyOn(service, 'getToken').mockResolvedValue({
      address: 'ct_aex9',
      sale_address: 'ct_sale',
      total_supply: new BigNumber(0),
    } as any);
    jest.spyOn(service, '_loadHoldersData').mockResolvedValue({
      holders: [],
      truncated: false,
      contractRead: true,
    });

    await expect(
      service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any),
    ).resolves.toBe('written');

    // Rows left from the last holders would otherwise stay listed for good.
    expect(upsertRepository.upsert).not.toHaveBeenCalled();
    const pruneIndex = pruneIndexOf(manager.query);
    expect(pruneIndex).toBeGreaterThan(0);
    expect(manager.query.mock.calls[pruneIndex][1]).toEqual(['ct_aex9', []]);
    expect(tokensRepository.update.mock.calls[0][1]).toEqual({
      holders_count: 0,
    });
  });

  it('keeps the stored holders when a token with supply reads no holders', async () => {
    tokensRepository.findOne.mockResolvedValue({
      holder_trade_version: '0',
      total_supply: new BigNumber(5),
    });
    const holdersRepository = {
      manager: { transaction: jest.fn() },
      delete: jest.fn(),
    };
    (service as any).tokenHoldersRepository = holdersRepository;
    jest.spyOn(service, 'getToken').mockResolvedValue({
      address: 'ct_aex9',
      sale_address: 'ct_sale',
      total_supply: new BigNumber(5),
    } as any);
    jest.spyOn(service, '_loadHoldersData').mockResolvedValue({
      holders: [],
      truncated: false,
      contractRead: true,
    });

    // null keeps the refresh mark, so the token is read again.
    await expect(
      service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any),
    ).resolves.toBeNull();

    expect(holdersRepository.manager.transaction).not.toHaveBeenCalled();
    expect(tokensRepository.update).not.toHaveBeenCalled();
  });

  it('keeps the stored holders when the contract cannot be read and mdw lists none', async () => {
    const holdersRepository = {
      manager: { transaction: jest.fn() },
      delete: jest.fn(),
    };
    (service as any).tokenHoldersRepository = holdersRepository;
    jest.spyOn(service, 'getToken').mockResolvedValue({
      address: 'ct_aex9',
      sale_address: 'ct_sale',
      // What a failed total_supply() read stores.
      total_supply: new BigNumber(0),
    } as any);
    jest
      .spyOn(service, 'getTokenContractsBySaleAddress')
      .mockResolvedValue(undefined);
    (fetchJson as jest.Mock).mockResolvedValueOnce({ data: [], next: null });

    await expect(
      service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any),
    ).resolves.toBeNull();

    expect(fetchJson).toHaveBeenCalledWith(
      expect.stringContaining('/v3/aex9/ct_aex9/balances'),
    );
    expect(holdersRepository.manager.transaction).not.toHaveBeenCalled();
    expect(tokensRepository.update).not.toHaveBeenCalled();
  });

  it('skips the holder swap entirely when the middleware response was truncated', async () => {
    const holdersRepository = {
      manager: { transaction: jest.fn() },
      delete: jest.fn(),
    };
    (service as any).tokenHoldersRepository = holdersRepository;
    jest.spyOn(service, 'getToken').mockResolvedValue({
      address: 'ct_aex9',
      sale_address: 'ct_sale',
    } as any);
    jest.spyOn(service, '_loadHoldersData').mockResolvedValue({
      holders: [{ id: 'h1' }],
      truncated: true,
    } as any);

    // null keeps the refresh mark: nothing was stored.
    await expect(
      service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any),
    ).resolves.toBeNull();

    // Pruning on partial data would delete live holders.
    expect(holdersRepository.manager.transaction).not.toHaveBeenCalled();
    expect(tokensRepository.update).not.toHaveBeenCalled();
  });

  it('chunks an oversized holder upsert below the bind-param limit', async () => {
    const upsertRepository = { upsert: jest.fn() };
    const manager = {
      getRepository: holderSyncRepository(upsertRepository),
      query: holderSyncQuery(),
    };
    const holdersRepository = {
      manager: { transaction: jest.fn(async (cb: any) => cb(manager)) },
      delete: jest.fn(),
    };
    (service as any).tokenHoldersRepository = holdersRepository;
    jest.spyOn(service, 'getToken').mockResolvedValue({
      address: 'ct_aex9',
      sale_address: 'ct_sale',
    } as any);
    const holders = Array.from({ length: 5001 }, (_, i) => ({ id: `h${i}` }));
    jest.spyOn(service, '_loadHoldersData').mockResolvedValue({
      holders,
      truncated: false,
    } as any);

    await service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any);

    // One statement per 5000 rows stays under Postgres's 65,535-bind limit.
    expect(upsertRepository.upsert).toHaveBeenCalledTimes(2);
    expect(upsertRepository.upsert.mock.calls[0][0]).toHaveLength(5000);
    expect(upsertRepository.upsert.mock.calls[1][0]).toHaveLength(1);
    // Nothing is lost or duplicated by the chunking, and every statement stays
    // inside the bind budget the chunk size exists to respect.
    const upserted = upsertRepository.upsert.mock.calls.flatMap(
      (call: any[]) => call[0],
    );
    expect(upserted.map((holder: { id: string }) => holder.id)).toEqual(
      holders.map((holder) => holder.id).sort(),
    );
    for (const call of upsertRepository.upsert.mock.calls as any[][]) {
      expect(call[0].length * 4).toBeLessThanOrEqual(65535);
    }
    // The prune still sees every id as one array bind.
    const pruneCalls = manager.query.mock.calls.filter((call: any[]) =>
      String(call[0]).includes('DELETE FROM token_holder'),
    );
    expect(pruneCalls).toHaveLength(1);
    expect(pruneCalls[0][1][1]).toHaveLength(5001);
  });

  it('writes nothing when another sync holds the per-token advisory lock', async () => {
    const upsertRepository = { upsert: jest.fn() };
    const manager = {
      getRepository: holderSyncRepository(upsertRepository),
      query: holderSyncQuery(false),
    };
    const holdersRepository = {
      manager: { transaction: jest.fn(async (cb: any) => cb(manager)) },
      delete: jest.fn(),
    };
    (service as any).tokenHoldersRepository = holdersRepository;
    jest.spyOn(service, 'getToken').mockResolvedValue({
      address: 'ct_aex9',
      sale_address: 'ct_sale',
    } as any);
    jest.spyOn(service, '_loadHoldersData').mockResolvedValue({
      holders: [{ id: 'h1' }],
      truncated: false,
    } as any);

    await expect(
      service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any),
    ).resolves.toBeNull();

    // Bailing out is the point: the holder of the lock is mid-write on the
    // same token, and racing it is what deadlocks.
    expect(upsertRepository.upsert).not.toHaveBeenCalled();
    expect(pruneIndexOf(manager.query)).toBe(-1);
    // holders_count must not advance past rows that were never written.
    expect(tokensRepository.update).not.toHaveBeenCalled();
  });

  it.each([
    ['a trade committed during the read', { holder_trade_version: '1' }],
    ['a trade holds the token row', null],
  ])('asks for a retry when %s', async (_case, current) => {
    tokensRepository.findOne
      .mockResolvedValueOnce({
        holder_trade_version: '0',
        total_supply: new BigNumber(0),
      })
      .mockResolvedValueOnce(current);
    const upsertRepository = { upsert: jest.fn() };
    const manager = {
      getRepository: holderSyncRepository(upsertRepository),
      query: holderSyncQuery(),
    };
    (service as any).tokenHoldersRepository = {
      manager: { transaction: jest.fn(async (cb: any) => cb(manager)) },
    };
    jest.spyOn(service, 'getToken').mockResolvedValue({
      address: 'ct_aex9',
      sale_address: 'ct_sale',
    } as any);
    jest.spyOn(service, '_loadHoldersData').mockResolvedValue({
      holders: [{ id: 'h1' }],
      truncated: false,
    } as any);

    await expect(
      service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any),
    ).resolves.toBe('retry');

    expect(upsertRepository.upsert).not.toHaveBeenCalled();
    expect(pruneIndexOf(manager.query)).toBe(-1);
    expect(tokensRepository.update).not.toHaveBeenCalled();
  });

  it('scopes the advisory lock to the token, not the whole table', async () => {
    const upsertRepository = { upsert: jest.fn() };
    const manager = {
      getRepository: holderSyncRepository(upsertRepository),
      query: holderSyncQuery(),
    };
    const holdersRepository = {
      manager: { transaction: jest.fn(async (cb: any) => cb(manager)) },
      delete: jest.fn(),
    };
    (service as any).tokenHoldersRepository = holdersRepository;
    jest.spyOn(service, 'getToken').mockResolvedValue({
      address: 'ct_aex9',
      sale_address: 'ct_sale',
    } as any);
    jest.spyOn(service, '_loadHoldersData').mockResolvedValue({
      holders: [{ id: 'h1' }],
      truncated: false,
    } as any);

    await service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any);

    const [lockSql, lockParams] = manager.query.mock.calls[0];
    // A global lock would serialise every token's sync behind one writer.
    expect(lockSql).toContain('hashtext($2)');
    expect(lockParams[1]).toBe('ct_aex9');
    // 2-arg keyspace, so it cannot collide with the single-key advisory locks
    // held elsewhere in the app.
    expect(lockParams[0]).toBe(0x746b686c);
  });

  it('does not prune when the holder upsert fails', async () => {
    const upsertRepository = {
      upsert: jest.fn().mockRejectedValue(new Error('db down')),
    };
    const manager = {
      getRepository: holderSyncRepository(upsertRepository),
      query: holderSyncQuery(),
    };
    const holdersRepository = {
      manager: { transaction: jest.fn(async (cb: any) => cb(manager)) },
      delete: jest.fn(),
    };
    (service as any).tokenHoldersRepository = holdersRepository;
    jest.spyOn(service, 'getToken').mockResolvedValue({
      address: 'ct_aex9',
      sale_address: 'ct_sale',
    } as any);
    jest.spyOn(service, '_loadHoldersData').mockResolvedValue({
      holders: [{ id: 'h1' }],
      truncated: false,
    } as any);

    // A swallowed upsert error here would let the prune delete live holders.
    await expect(
      service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any),
    ).rejects.toThrow('db down');

    expect(pruneIndexOf(manager.query)).toBe(-1);
    expect(tokensRepository.update).not.toHaveBeenCalled();
  });

  it.each([
    ['the token is unknown', null],
    ['the token has no aex9 address', { sale_address: 'ct_sale' }],
  ])('stores nothing and returns null when %s', async (_case, token) => {
    const holdersRepository = { manager: { transaction: jest.fn() } };
    (service as any).tokenHoldersRepository = holdersRepository;
    jest.spyOn(service, 'getToken').mockResolvedValue(token as any);
    jest.spyOn(service, 'getTokenAex9Address').mockResolvedValue(null);
    const loadHolders = jest.spyOn(service, '_loadHoldersData');

    await expect(
      service.loadAndSaveTokenHoldersFromMdw('ct_sale' as any),
    ).resolves.toBeNull();

    expect(loadHolders).not.toHaveBeenCalled();
    expect(holdersRepository.manager.transaction).not.toHaveBeenCalled();
    expect(tokensRepository.update).not.toHaveBeenCalled();
  });

  // The DataSource ignores a null where value (database.ts), so the lookup
  // would match any token's rows and every pull of a new token would queue a
  // holders sync.
  it('reports no stored holders for a token without an aex9 address, without querying', async () => {
    const existsBy = jest.fn().mockResolvedValue(true);
    (service as any).tokenHoldersRepository = { existsBy };

    await expect(
      service.hasStoredHolders({
        sale_address: 'ct_sale',
        address: null,
      } as any),
    ).resolves.toBe(false);

    expect(existsBy).not.toHaveBeenCalled();
  });

  it('marks middleware holder loading as truncated when the response is missing data before any holders are loaded', async () => {
    jest.spyOn(service, '_loadHoldersFromContract').mockResolvedValue([]);
    (fetchJson as jest.Mock).mockResolvedValueOnce({ data: null, next: null });

    const result = await service._loadHoldersData(
      { sale_address: 'ct_sale' } as any,
      'ct_aex9',
    );

    expect(result).toEqual({
      holders: [],
      truncated: true,
      contractRead: true,
    });
  });

  // contractRead lets an empty read delete every row, so anything but an array
  // from the contract must not count as a read.
  it.each([null, undefined])(
    'does not count a contract result of %s as a read',
    async (contractHolders) => {
      jest
        .spyOn(service, '_loadHoldersFromContract')
        .mockResolvedValue(contractHolders);
      (fetchJson as jest.Mock).mockResolvedValueOnce({ data: [], next: null });

      const result = await service._loadHoldersData(
        { sale_address: 'ct_sale' } as any,
        'ct_aex9',
      );

      expect(result).toEqual({
        holders: [],
        truncated: false,
        contractRead: false,
      });
    },
  );

  it('marks middleware holder loading as truncated when cursor validation fails', async () => {
    jest.spyOn(service, '_loadHoldersFromContract').mockResolvedValue([]);
    (fetchJson as jest.Mock).mockResolvedValueOnce({
      data: [{ account_id: 'ak_holder', amount: '10' }],
      next: 'https://evil.test/v3/aex9/ct_aex9/balances',
    });

    const result = await service._loadHoldersData(
      { sale_address: 'ct_sale' } as any,
      'ct_aex9',
    );

    expect(result.truncated).toBe(true);
    expect(result.holders).toHaveLength(1);
  });

  it('uses upsert and reload when creating a token from a raw transaction', async () => {
    communityFactoryService.getCurrentFactory.mockResolvedValue({
      address: 'ct_factory',
      collections: { word: true },
    });
    jest.spyOn(service, 'findByNameOrSymbol').mockResolvedValue(null);
    tokensRepository.findOneBy
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        sale_address: 'ct_sale',
        name: 'BLA',
      });

    const token = await service.createTokenFromRawTransaction({
      hash: 'th_hash',
      microTime: '2026-03-24T11:49:27.106Z',
      tx: {
        function: 'create_community',
        return_type: 'ok',
        return: {
          value: [{ value: 'ct_dao' }, { value: 'ct_sale' }],
        },
        arguments: [{ value: 'word' }, { value: 'BLA' }],
        callerId: 'ak_creator',
        contractId: 'ct_factory',
      },
    });

    expect(tokensRepository.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        dao_address: 'ct_dao',
        sale_address: 'ct_sale',
        factory_address: 'ct_factory',
        creator_address: 'ak_creator',
        name: 'BLA',
        symbol: 'BLA',
        create_tx_hash: 'th_hash',
      }),
      {
        conflictPaths: ['sale_address'],
      },
    );
    expect(tokensRepository.save).not.toHaveBeenCalled();
    expect(pullTokenInfoQueue.add).toHaveBeenCalledWith(
      { saleAddress: 'ct_sale' },
      expect.objectContaining({
        jobId: 'pullTokenInfo-ct_sale',
        lifo: true,
        removeOnComplete: true,
      }),
    );
    expect(token).toEqual({
      sale_address: 'ct_sale',
      name: 'BLA',
    });
  });

  it('fills in an existing token from its create tx without replacing it', async () => {
    communityFactoryService.getCurrentFactory.mockResolvedValue({
      address: 'ct_factory',
      collections: { word: true },
    });
    const existing = {
      sale_address: 'ct_sale',
      name: 'BLA',
      symbol: 'BLA',
      address: 'ct_aex9',
      dao_address: null,
      tx_count: 3,
      holders_count: 2,
    };
    jest
      .spyOn(service, 'findByNameOrSymbol')
      .mockResolvedValue(existing as any);
    tokensRepository.findOneBy.mockResolvedValue(existing);

    await service.createTokenFromRawTransaction({
      hash: 'th_hash',
      microTime: '2026-03-24T11:49:27.106Z',
      tx: {
        function: 'create_community',
        return_type: 'ok',
        return: {
          value: [{ value: 'ct_dao' }, { value: 'ct_sale' }],
        },
        arguments: [{ value: 'word' }, { value: 'BLA' }],
        callerId: 'ak_creator',
        contractId: 'ct_factory',
      },
    });

    expect(tokensRepository.delete).not.toHaveBeenCalled();
    expect(tokensRepository.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        sale_address: 'ct_sale',
        dao_address: 'ct_dao',
        create_tx_hash: 'th_hash',
        address: 'ct_aex9',
        tx_count: 3,
        holders_count: 2,
      }),
      { conflictPaths: ['sale_address'] },
    );
  });

  describe('createTokenFromRawTransaction for a token already stored', () => {
    const stored = () => ({
      sale_address: 'ct_sale',
      name: 'BLA',
      symbol: 'BLA',
      address: 'ct_aex9',
      dao_address: 'ct_dao',
      factory_address: 'ct_factory',
      collection: 'word',
      creator_address: 'ak_creator',
      create_tx_hash: 'th_hash',
      created_at: new Date('2026-03-24T11:49:27.106Z'),
      holders_count: 2,
    });
    const createTx = () => ({
      hash: 'th_hash',
      microTime: '2026-03-24T11:49:27.106Z',
      tx: {
        function: 'create_community',
        return_type: 'ok',
        return: { value: [{ value: 'ct_dao' }, { value: 'ct_sale' }] },
        arguments: [{ value: 'word' }, { value: 'BLA' }],
        callerId: 'ak_creator',
        contractId: 'ct_factory',
      },
    });
    const givenStored = (
      existing: Record<string, unknown>,
      // Separate reads, as in the service: the snapshot and the current row.
      nameHit: Record<string, unknown> | null = { ...existing },
    ) => {
      communityFactoryService.getCurrentFactory.mockResolvedValue({
        address: 'ct_factory',
        collections: { word: true },
      });
      jest
        .spyOn(service, 'findByNameOrSymbol')
        .mockResolvedValue(nameHit as any);
      tokensRepository.findOneBy.mockResolvedValue(existing);
    };
    const replay = (
      existing: Record<string, unknown>,
      nameHit?: Record<string, unknown> | null,
    ) => {
      givenStored(existing, nameHit);
      return service.createTokenFromRawTransaction(createTx());
    };
    // `written` is what tells the daily replay which rows to re-read.
    const store = (
      existing: Record<string, unknown>,
      nameHit?: Record<string, unknown> | null,
    ) => {
      givenStored(existing, nameHit);
      return service.storeCreateTransaction(createTx());
    };

    it('leaves a row that already holds the create data unwritten', async () => {
      const existing = stored();

      await expect(replay(existing)).resolves.toBe(existing);

      expect(tokensRepository.upsert).not.toHaveBeenCalled();
      expect(tokensRepository.delete).not.toHaveBeenCalled();
      expect(pullTokenInfoQueue.add).toHaveBeenCalledWith(
        { saleAddress: 'ct_sale' },
        expect.objectContaining({ lifo: false }),
      );
      expect(tokenRefreshState.mark).not.toHaveBeenCalled();
    });

    // The upsert may have reset the row, and the pull clears only a mark it
    // read before its clean read.
    it('marks a row it rewrote before queueing its pull', async () => {
      await replay({ ...stored(), creator_address: 'ak_other' });

      expect(tokenRefreshState.mark).toHaveBeenCalledWith(['ct_sale']);
      expect(tokenRefreshState.mark.mock.invocationCallOrder[0]).toBeLessThan(
        pullTokenInfoQueue.add.mock.invocationCallOrder[0],
      );
    });

    it('still queues the pull of a rewritten row when its mark fails', async () => {
      tokenRefreshState.mark.mockRejectedValue(new Error('db down'));
      const errorLog = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);

      await replay({ ...stored(), creator_address: 'ak_other' });

      expect(errorLog).toHaveBeenCalledWith(
        'markForRefresh->error:: ct_sale',
        expect.stringContaining('db down'),
      );
      expect(pullTokenInfoQueue.add).toHaveBeenCalledWith(
        { saleAddress: 'ct_sale' },
        expect.objectContaining({ lifo: false }),
      );
    });

    it('reports a row that already holds the create data as not written', async () => {
      const existing = stored();

      await expect(store(existing)).resolves.toEqual({
        token: existing,
        isNewToken: false,
        written: false,
      });
      expect(pullTokenInfoQueue.add).not.toHaveBeenCalled();
    });

    it('reports a new row as new and written', async () => {
      const row = stored();
      givenStored(row, null);
      // No row before the upsert, the new one after it.
      tokensRepository.findOneBy.mockResolvedValueOnce(null);

      await expect(service.storeCreateTransaction(createTx())).resolves.toEqual(
        { token: row, isNewToken: true, written: true },
      );
      expect(tokensRepository.upsert).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['dao_address', 'ct_other_dao'],
      ['factory_address', 'ct_old_factory'],
      ['collection', null],
      ['creator_address', 'ak_other'],
      ['name', 'OLD'],
      ['symbol', 'OLD'],
      ['create_tx_hash', null],
      ['created_at', new Date('2026-03-24T11:49:27.107Z')],
      ['created_at', null],
    ])('rewrites the row when %s differs', async (field, value) => {
      await expect(
        store({ ...stored(), [field]: value }),
      ).resolves.toMatchObject({ isNewToken: false, written: true });

      expect(tokensRepository.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          sale_address: 'ct_sale',
          dao_address: 'ct_dao',
          factory_address: 'ct_factory',
          collection: 'word',
          creator_address: 'ak_creator',
          name: 'BLA',
          symbol: 'BLA',
          create_tx_hash: 'th_hash',
          created_at: new Date('2026-03-24T11:49:27.106Z'),
          holders_count: 2,
        }),
        { conflictPaths: ['sale_address'] },
      );
    });

    it('rewrites a matching row once the name lookup hit a same-name token on another sale', async () => {
      await expect(
        store(stored(), { sale_address: 'ct_twin', name: 'BLA' }),
      ).resolves.toMatchObject({ isNewToken: false, written: true });

      expect(tokensRepository.delete).toHaveBeenCalledWith('ct_twin');
      expect(tokensRepository.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          sale_address: 'ct_sale',
          creator_address: 'ak_creator',
        }),
        { conflictPaths: ['sale_address'] },
      );
    });
  });

  describe('createTokenFromRawTransaction for a same-name token', () => {
    // Snake case as /v3/transactions returns it; saveTransaction passes the
    // camelCased payload instead.
    const call = (tx: Record<string, unknown> = {}) => ({
      hash: 'th_new',
      micro_time: 1793759698409,
      tx: {
        type: 'ContractCallTx',
        contract_id: 'ct_factory',
        caller_id: 'ak_creator',
        function: 'create_community',
        return_type: 'ok',
        arguments: [{ value: 'word' }, { value: 'BLA' }],
        return: { value: [{ value: 'ct_dao' }, { value: 'ct_new_sale' }] },
        ...tx,
      },
    });

    beforeEach(() => {
      communityFactoryService.getCurrentFactory.mockResolvedValue({
        address: 'ct_factory',
        collections: { word: true },
      });
      jest
        .spyOn(service, 'findByNameOrSymbol')
        .mockResolvedValue({ sale_address: 'ct_real', name: 'BLA' } as any);
    });

    it.each([
      ['another contract', { contract_id: 'ct_lookalike' }],
      [
        'another contract in a camelCased payload',
        { contract_id: undefined, contractId: 'ct_lookalike' },
      ],
      ['no contract id', { contract_id: undefined }],
    ])('keeps the real token when %s is called', async (_, tx) => {
      await expect(
        service.createTokenFromRawTransaction(call(tx)),
      ).resolves.toBeNull();

      expect(tokensRepository.delete).not.toHaveBeenCalled();
      expect(tokensRepository.upsert).not.toHaveBeenCalled();
    });

    it('replaces it with the sale the current factory created', async () => {
      tokensRepository.findOneBy.mockResolvedValue({
        sale_address: 'ct_new_sale',
      });

      await service.createTokenFromRawTransaction(call());

      expect(tokensRepository.delete).toHaveBeenCalledWith('ct_real');
      expect(tokensRepository.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          sale_address: 'ct_new_sale',
          factory_address: 'ct_factory',
          creator_address: 'ak_creator',
        }),
        { conflictPaths: ['sale_address'] },
      );
    });
  });

  describe('getTokeLivePrice', () => {
    afterEach(() => jest.restoreAllMocks());

    it('reuses the token contract and its meta info on a later refresh, but not the owner or beneficiary', async () => {
      const saleState = {
        owner: 'ak_owner',
        beneficiary: 'ak_beneficiary',
        bonding_curve: 'ct_curve',
        token_contract: 'ct_aex9',
      };
      const tokenContract = {
        $options: { address: 'ct_aex9' },
        meta_info: jest.fn().mockResolvedValue({
          decodedResult: { name: 'WORD', symbol: 'WORD', decimals: 18n },
        }),
        total_supply: jest
          .fn()
          .mockResolvedValue({ decodedResult: 10n ** 21n }),
      };
      const sale = new BondingCurveTokenSale(
        {
          $options: { address: 'ct_sale' },
          token_contract: jest
            .fn()
            .mockResolvedValue({ decodedResult: 'ct_aex9' }),
          get_state: jest
            .fn()
            .mockResolvedValueOnce({ decodedResult: saleState })
            // set_owner and set_beneficiary can change these between refreshes.
            .mockResolvedValue({
              decodedResult: {
                ...saleState,
                owner: 'ak_new_owner',
                beneficiary: 'ak_new_beneficiary',
              },
            }),
          price: jest
            .fn()
            .mockResolvedValue({ decodedResult: 2n * 10n ** 18n }),
          sell_return: jest
            .fn()
            .mockResolvedValue({ decodedResult: 10n ** 18n }),
        } as any,
        { getContext: () => ({}) } as any,
      );
      // The SDK's own load, which goes to the node each time it runs.
      const loadTokenContract = jest
        .spyOn(Contract, 'initialize')
        .mockResolvedValue(tokenContract as any);
      (initTokenSale as jest.Mock).mockResolvedValueOnce({ instance: sale });
      (service as any).aeSdkService = {
        sdk: { getBalance: jest.fn().mockResolvedValue('0') },
      };
      (service as any).aePricingService = {
        getPriceData: jest.fn().mockResolvedValue({}),
      };
      const token = { sale_address: 'ct_sale' } as any;

      await service.getTokeLivePrice(token);
      const coldMetaInfoReads = tokenContract.meta_info.mock.calls.length;
      const refreshed = await service.getTokeLivePrice(token);

      expect(loadTokenContract).toHaveBeenCalledTimes(1);
      expect(tokenContract.meta_info).toHaveBeenCalledTimes(coldMetaInfoReads);
      expect(refreshed).toMatchObject({
        address: 'ct_aex9',
        name: 'WORD',
        symbol: 'WORD',
        owner_address: 'ak_new_owner',
        beneficiary_address: 'ak_new_beneficiary',
        bonding_curve_address: 'ct_curve',
      });
      expect(refreshed.price.toFixed()).toBe('2');
      expect(refreshed.sell_price.toFixed()).toBe('1');
    });
  });

  describe('readTokenLiveState', () => {
    const token = { sale_address: 'ct_sale' } as any;
    let sale: Record<string, jest.Mock>;
    let tokenContract: Record<string, any>;

    beforeEach(() => {
      sale = {
        price: jest.fn().mockResolvedValue('2'),
        sellReturn: jest.fn().mockResolvedValue('1'),
        metaInfo: jest.fn().mockResolvedValue({
          token: { name: 'WORD', symbol: 'WORD', address: 'ct_aex9' },
          owner: 'ak_dao',
          beneficiary: 'ak_dao',
          bondingCurve: 'ct_curve',
        }),
      };
      tokenContract = {
        $options: { address: 'ct_aex9' },
        total_supply: jest.fn().mockResolvedValue({ decodedResult: 10n }),
      };
      service.contracts['ct_sale'] = {
        instance: sale as any,
        tokenContractInstance: tokenContract as any,
      };
      (service as any).aeSdkService = {
        sdk: { getBalance: jest.fn().mockResolvedValue('7') },
      };
      (service as any).aePricingService = {
        getPriceData: jest.fn().mockResolvedValue({}),
      };
    });

    it('reports a clean read without marking the token', async () => {
      const read = await service.readTokenLiveState(token);

      expect(read.failedReads).toEqual([]);
      expect(read.data.total_supply.toFixed()).toBe('10');
      expect(read.data.dao_balance.toFixed()).toBe('7');
      expect(tokenRefreshState.mark).not.toHaveBeenCalled();
    });

    it('reports the reads that failed, keeps their zeros, and marks the token', async () => {
      tokenContract.total_supply.mockRejectedValue(new Error('node down'));
      sale.sellReturn.mockRejectedValue(new Error('node down'));
      sale.metaInfo.mockRejectedValue(new Error('node down'));

      const read = await service.readTokenLiveState(token);

      expect(read.failedReads).toEqual([
        'total_supply',
        'sell_price',
        'meta_info',
      ]);
      expect(read.data.total_supply.toFixed()).toBe('0');
      expect(read.data.sell_price.toFixed()).toBe('0');
      // No beneficiary without meta info, so the DAO balance reads as zero.
      expect(read.data.dao_balance.toFixed()).toBe('0');
      expect(read.data.price.toFixed()).toBe('2');
      expect(tokenRefreshState.mark).toHaveBeenCalledWith(['ct_sale']);
    });

    it('reports a failed price read', async () => {
      sale.price.mockRejectedValue(new Error('node down'));

      const read = await service.readTokenLiveState(token);

      expect(read.failedReads).toEqual(['price']);
      expect(tokenRefreshState.mark).toHaveBeenCalledWith(['ct_sale']);
    });

    it('returns the read when the mark fails', async () => {
      sale.price.mockRejectedValue(new Error('node down'));
      tokenRefreshState.mark.mockRejectedValue(new Error('db down'));

      const read = await service.readTokenLiveState(token);

      expect(read.failedReads).toEqual(['price']);
    });

    it('reports a missing contract without marking, since nothing is stored', async () => {
      jest.spyOn(service, 'getTokenContracts').mockResolvedValue(undefined);

      const read = await service.readTokenLiveState(token);

      expect(read).toEqual({ data: {}, failedReads: ['contract'] });
      expect(tokenRefreshState.mark).not.toHaveBeenCalled();
    });

    // The BCL plugin's live trade path stores these zeros through it.
    it('keeps getTokeLivePrice returning only the state, and still marks a failed read', async () => {
      sale.price.mockRejectedValue(new Error('node down'));

      const data = await service.getTokeLivePrice(token);

      expect(data).not.toHaveProperty('failedReads');
      expect(data.price.toFixed()).toBe('0');
      expect(tokenRefreshState.mark).toHaveBeenCalledWith(['ct_sale']);
    });

    it('syncTokenPrice stores the state and returns the read', async () => {
      sale.price.mockRejectedValue(new Error('node down'));
      tokensRepository.update.mockResolvedValue({ affected: 1 });
      const handleTokenUpdated = jest.fn();
      (service as any).tokenWebsocketGateway = { handleTokenUpdated };

      const read = await service.syncTokenPrice(token);

      expect(read.failedReads).toEqual(['price']);
      expect(tokensRepository.update).toHaveBeenCalledWith(
        'ct_sale',
        read.data,
      );
      expect(handleTokenUpdated).toHaveBeenCalledWith({
        sale_address: 'ct_sale',
        data: read.data,
      });
    });

    it('syncTokenPrice returns undefined when nothing was stored', async () => {
      tokensRepository.update.mockRejectedValue(new Error('db down'));

      await expect(service.syncTokenPrice(token)).resolves.toBeUndefined();
    });
  });

  describe('getToken for a sale address not in the database', () => {
    const FACTORY = 'ct_25cqTw85wkF5cbcozmHHUCuybnfH9WaRZXSgEcNNXG9LsCJWTN';
    const SALE = 'ct_2ZvHbJwx2jxaCFataLSjAavGAoG7JnZgwc1Gw3U4huv9GYTfw6';
    const AEX9 = 'ct_2uvAiwHksaztBbGny4DsuvupKNFegeC1GWsLEZb6t9aXzC3PoK';
    const CREATOR = 'ak_2MCVhgx8jReW332W95fYK6QqcMvjwjS2sZm1g8M96ytu7x4oT4';
    const DAO = 'ct_2iWqCcQS3bYFwAyXQnVz3KNdPBzxT9WXyAy1RMbwV8Yk5hsCyW';
    const COLLECTION =
      'WORDS-ak_2X6puZgdPKcfjSVdUGs2bvsvkbsCLN8XbKQwSVtqLUBc3518bi';
    const CREATE_TX_HASH =
      'th_2tycccjfepCvEKwXjDjA7aCobLVZXihpZuvabqVs1JyP9rXNaV';

    // Mainnet MDW /v3/transactions/{hash} for the call that created RTTT,
    // trimmed to the fields the indexer reads.
    const createTx = (tx: Record<string, unknown> = {}) => ({
      hash: CREATE_TX_HASH,
      micro_time: 1793759698409,
      tx: {
        type: 'ContractCallTx',
        contract_id: FACTORY,
        caller_id: CREATOR,
        function: 'create_community',
        result: 'ok',
        return_type: 'ok',
        arguments: [
          { type: 'string', value: COLLECTION },
          { type: 'string', value: 'RTTT' },
        ],
        return: {
          type: 'tuple',
          value: [
            { type: 'contract', value: DAO },
            { type: 'contract', value: SALE },
            {
              type: 'contract',
              value: 'ct_TBYmr69wKigVT8RtKcPxcr7p5DaZkMZdcAQhNnEK5ukVUWnW7',
            },
          ],
        },
        ...tx,
      },
    });

    const indexed = (tx?: Record<string, unknown>) => ({
      [`/v2/contracts/${SALE}`]: {
        contract: SALE,
        source_tx_hash: CREATE_TX_HASH,
      },
      [`/v3/transactions/${CREATE_TX_HASH}`]: createTx(tx),
    });

    // Answers 404 for anything else, as the middleware does before it has
    // indexed a contract or transaction.
    const serveMdw = (routes: Record<string, unknown>) =>
      (fetchJson as jest.Mock).mockImplementation(async (url: string) => {
        const path = url.replace(ACTIVE_NETWORK.middlewareUrl, '');
        if (!(path in routes)) {
          throw new FetchJsonHttpError('not found', 404);
        }
        if (routes[path] instanceof Error) {
          throw routes[path];
        }
        return routes[path];
      });

    let rows: Record<string, any>;
    let sleep: jest.SpyInstance;

    beforeEach(() => {
      rows = {};
      tokensRepository.upsert.mockImplementation(async (row) => {
        rows[row.sale_address] = { ...rows[row.sale_address], ...row };
      });
      tokensRepository.update.mockImplementation(async (saleAddress, data) => {
        Object.assign(rows[saleAddress], data);
      });
      jest
        .spyOn(service, 'findByAddress')
        .mockImplementation(async (address) => rows[address] ?? null);

      communityFactoryService.getCurrentFactory.mockResolvedValue({
        address: FACTORY,
        collections: {},
      });
      jest.spyOn(service, 'getTokenContractsBySaleAddress').mockResolvedValue({
        instance: {
          metaInfo: jest.fn().mockResolvedValue({
            token: { address: AEX9, name: 'RTTT', symbol: 'RTTT' },
          }),
        },
      } as any);
      jest.spyOn(service, 'syncTokenPrice').mockResolvedValue(undefined);
      sleep = jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);
    });

    const expectNothingWritten = () => {
      expect(tokensRepository.delete).not.toHaveBeenCalled();
      expect(tokensRepository.upsert).not.toHaveBeenCalled();
      expect(tokensRepository.update).not.toHaveBeenCalled();
      expect(tokenRefreshState.mark).not.toHaveBeenCalled();
    };

    it('creates a token minted by the current factory', async () => {
      serveMdw(indexed());

      await expect(service.getToken(SALE)).resolves.toMatchObject({
        sale_address: SALE,
        address: AEX9,
        name: 'RTTT',
        symbol: 'RTTT',
        factory_address: FACTORY,
        creator_address: CREATOR,
        collection: COLLECTION,
        created_at: new Date(1793759698409),
      });
      // In the insert itself, so the row never exists without them.
      expect(tokensRepository.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          sale_address: SALE,
          dao_address: DAO,
          create_tx_hash: CREATE_TX_HASH,
          collection: COLLECTION,
        }),
        { conflictPaths: ['sale_address'] },
      );
      expect(tokensRepository.delete).toHaveBeenCalledWith({
        symbol: 'RTTT',
        name: 'RTTT',
        sale_address: Not(SALE),
        collection: Or(Equal(COLLECTION), IsNull()),
      });
    });

    it('marks the new token, whose holders it does not sync', async () => {
      serveMdw(indexed());

      await service.getToken(SALE);

      expect(tokenRefreshState.mark).toHaveBeenCalledWith([SALE]);
      expect(tokensRepository.upsert.mock.invocationCallOrder[0]).toBeLessThan(
        tokenRefreshState.mark.mock.invocationCallOrder[0],
      );
    });

    it('still creates the token when the mark fails', async () => {
      serveMdw(indexed());
      tokenRefreshState.mark.mockRejectedValue(new Error('db down'));
      jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);

      await expect(service.getToken(SALE)).resolves.toMatchObject({
        sale_address: SALE,
        factory_address: FACTORY,
      });
    });

    it('leaves the real token alone when a lookalike contract is looked up', async () => {
      const LOOKALIKE = 'ct_lookalike';
      rows[SALE] = { sale_address: SALE, name: 'RTTT', symbol: 'RTTT' };
      serveMdw({
        [`/v2/contracts/${LOOKALIKE}`]: {
          contract: LOOKALIKE,
          source_tx_hash: 'th_deploy',
        },
        '/v3/transactions/th_deploy': {
          hash: 'th_deploy',
          tx: {
            type: 'ContractCreateTx',
            contract_id: LOOKALIKE,
            owner_id: 'ak_attacker',
            return_type: 'ok',
          },
        },
      });

      await expect(service.getToken(LOOKALIKE)).resolves.toBeNull();

      expectNothingWritten();
      expect(sleep).not.toHaveBeenCalled();
    });

    it.each([
      ['a create_community on another factory', { contract_id: 'ct_other' }],
      ['another factory entrypoint', { function: 'create_collection' }],
      [
        'a factory call that returned another sale',
        {
          return: {
            type: 'tuple',
            value: [
              { type: 'contract', value: 'ct_dao' },
              { type: 'contract', value: 'ct_other' },
            ],
          },
        },
      ],
      ['a reverted factory call', { return_type: 'revert' }],
    ])('rejects a sale created by %s', async (_, tx) => {
      serveMdw(indexed(tx));

      await expect(service.getToken(SALE)).resolves.toBeNull();

      expectNothingWritten();
      expect(sleep).not.toHaveBeenCalled();
    });

    it('waits for the middleware to index a new sale', async () => {
      serveMdw({});
      sleep.mockImplementationOnce(async () => {
        serveMdw(indexed());
      });

      await expect(service.getToken(SALE)).resolves.toMatchObject({
        sale_address: SALE,
        factory_address: FACTORY,
      });
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    it('writes nothing when the middleware never indexes the sale', async () => {
      serveMdw({});

      await expect(service.getToken(SALE)).rejects.toThrow(
        'failed to load the create transaction',
      );

      expectNothingWritten();
      expect(fetchJson).toHaveBeenCalledTimes(3);
    });

    it('fails without retrying or writing when the middleware errors', async () => {
      serveMdw({
        [`/v2/contracts/${SALE}`]: new FetchJsonHttpError('bad gateway', 502),
      });

      await expect(service.getToken(SALE)).rejects.toThrow('bad gateway');

      expectNothingWritten();
      expect(sleep).not.toHaveBeenCalled();
    });

    describe('through lookupToken', () => {
      // A real contract that is not a sale: the AEX9 token beside it.
      const NON_SALE = AEX9;
      const deployedDirectly = {
        [`/v2/contracts/${NON_SALE}`]: {
          contract: NON_SALE,
          source_tx_hash: 'th_deploy',
        },
        '/v3/transactions/th_deploy': {
          hash: 'th_deploy',
          tx: {
            type: 'ContractCreateTx',
            contract_id: NON_SALE,
            return_type: 'ok',
          },
        },
      };

      let now: number;

      beforeEach(() => {
        now = 1_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
      });

      afterEach(() => {
        jest.restoreAllMocks();
      });

      it('creates a token minted by the current factory', async () => {
        serveMdw(indexed());

        await expect(service.lookupToken(SALE, true)).resolves.toMatchObject({
          sale_address: SALE,
          factory_address: FACTORY,
          create_tx_hash: CREATE_TX_HASH,
        });
        expect(service.findByAddress).toHaveBeenLastCalledWith(SALE, true);
      });

      it('answers an unknown address from one middleware request', async () => {
        serveMdw({});

        await expect(service.lookupToken(SALE)).resolves.toBeNull();

        expect(fetchJson).toHaveBeenCalledTimes(1);
        expect(service.getTokenContractsBySaleAddress).not.toHaveBeenCalled();
        expect(sleep).not.toHaveBeenCalled();
        expectNothingWritten();
      });

      it.each([
        ['the contract', {}],
        [
          'its create tx',
          {
            [`/v2/contracts/${SALE}`]: {
              contract: SALE,
              source_tx_hash: CREATE_TX_HASH,
            },
          },
        ],
      ])(
        'finds a new sale once the middleware has indexed %s',
        async (_, notYetIndexed) => {
          serveMdw(notYetIndexed);
          await expect(service.lookupToken(SALE)).resolves.toBeNull();

          serveMdw(indexed());
          await expect(service.lookupToken(SALE)).resolves.toMatchObject({
            sale_address: SALE,
          });
        },
      );

      it('rejects a malformed address without an upstream request', async () => {
        await expect(
          service.lookupToken(`${SALE.slice(0, -1)}7`),
        ).resolves.toBeNull();

        expect(fetchJson).not.toHaveBeenCalled();
        expect(service.getTokenContractsBySaleAddress).not.toHaveBeenCalled();
      });

      it('remembers a contract that is not a sale for an hour', async () => {
        serveMdw(deployedDirectly);

        await expect(service.lookupToken(NON_SALE)).resolves.toBeNull();
        now += 60 * 60 * 1000 - 1;
        await expect(service.lookupToken(NON_SALE)).resolves.toBeNull();
        expect(fetchJson).toHaveBeenCalledTimes(2);

        now += 1;
        await expect(service.lookupToken(NON_SALE)).resolves.toBeNull();
        expect(fetchJson).toHaveBeenCalledTimes(4);
        expect(service.getTokenContractsBySaleAddress).not.toHaveBeenCalled();
      });

      it('does not let a remembered contract affect getToken', async () => {
        serveMdw(deployedDirectly);
        await service.lookupToken(NON_SALE);

        await expect(service.getToken(NON_SALE)).resolves.toBeNull();

        expect(service.getTokenContractsBySaleAddress).toHaveBeenCalledWith(
          NON_SALE,
        );
        expect(fetchJson).toHaveBeenCalledTimes(4);
      });

      it('falls back to the waiting path when the middleware errors', async () => {
        serveMdw(indexed());
        (fetchJson as jest.Mock).mockRejectedValueOnce(
          new FetchJsonHttpError('bad gateway', 502),
        );

        await expect(service.lookupToken(SALE)).resolves.toMatchObject({
          sale_address: SALE,
        });
        expect(service.getTokenContractsBySaleAddress).toHaveBeenCalled();

        // createToken's own reads keep fetchJson's retries, as the indexer needs.
        const [, ...waiting] = (fetchJson as jest.Mock).mock.calls;
        expect(waiting).not.toHaveLength(0);
        expect(
          waiting.filter(
            ([, options, shouldNotRetry]) => shouldNotRetry || options?.signal,
          ),
        ).toEqual([]);
      });

      it('falls back when the deadline passes during a hung request', async () => {
        // Jest's fake timers don't drive AbortSignal.timeout.
        const deadline = new AbortController();
        const timeout = jest
          .spyOn(AbortSignal, 'timeout')
          .mockReturnValue(deadline.signal);
        serveMdw(indexed());
        (fetchJson as jest.Mock)
          .mockResolvedValueOnce(indexed()[`/v2/contracts/${SALE}`])
          .mockImplementationOnce((_url: string, { signal }: RequestInit) => {
            const hung = new Promise((_, reject) =>
              signal.addEventListener('abort', () => reject(signal.reason)),
            );
            deadline.abort();
            return hung;
          });

        await expect(service.lookupToken(SALE)).resolves.toMatchObject({
          sale_address: SALE,
        });

        // One 3 s deadline for both reads, and neither is retried.
        expect(timeout.mock.calls).toEqual([[3_000]]);
        for (const call of [1, 2]) {
          expect(fetchJson).toHaveBeenNthCalledWith(
            call,
            expect.any(String),
            { signal: deadline.signal },
            true,
          );
        }
      });

      it('returns a stored token without asking the middleware', async () => {
        rows[SALE] = { sale_address: SALE, name: 'RTTT' };

        await expect(service.lookupToken(SALE, true)).resolves.toBe(rows[SALE]);

        expect(service.findByAddress).toHaveBeenCalledWith(SALE, true);
        expect(fetchJson).not.toHaveBeenCalled();
      });

      it('resolves a name the database does not have yet', async () => {
        const token = { sale_address: SALE, name: 'RTTT' } as any;
        jest
          .spyOn(service, 'pullLatestCreatedTokensByNameOrSymbol')
          .mockResolvedValue(token);

        await expect(service.lookupToken('RTTT')).resolves.toBe(token);
      });
    });
  });

  describe('pullLatestCreatedTokensByNameOrSymbol', () => {
    const FACTORY = 'ct_factory';
    const call = (hash: string, name: string) => ({
      hash,
      tx: {
        function: 'create_community',
        arguments: [
          { type: 'string', value: 'WORDS' },
          { type: 'string', value: name },
        ],
      },
    });

    let now: number;
    let pages: Record<string, unknown[]>;

    // Serves the factory-call listing at either page size from one list.
    const serveCalls = (calls: unknown[]) => {
      pages = { '100': calls, '1': calls.slice(0, 1) };
    };
    const limits = () =>
      (fetchJson as jest.Mock).mock.calls.map(([url]) =>
        new URL(url).searchParams.get('limit'),
      );

    beforeEach(() => {
      now = 1_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      communityFactoryService.getCurrentFactory.mockResolvedValue({
        address: FACTORY,
      });
      serveCalls([call('th_2', 'OLDER'), call('th_1', 'OLDEST')]);
      (fetchJson as jest.Mock).mockImplementation(async (url: string) => {
        const params = new URL(url).searchParams;
        expect(params.get('contract')).toBe(FACTORY);
        return { data: pages[params.get('limit')] };
      });
      jest
        .spyOn(service, 'createTokenFromRawTransaction')
        .mockImplementation(async (tx) => ({ create_tx_hash: tx.hash }) as any);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('answers several names in the window from one fetch', async () => {
      await expect(
        Promise.all([
          service.pullLatestCreatedTokensByNameOrSymbol('MISSING'),
          service.pullLatestCreatedTokensByNameOrSymbol('OTHER'),
        ]),
      ).resolves.toEqual([null, null]);
      now += 9_999;
      await expect(
        service.pullLatestCreatedTokensByNameOrSymbol('THIRD'),
      ).resolves.toBeNull();

      expect(limits()).toEqual(['100']);
    });

    it('keeps the page while the newest hash is unchanged', async () => {
      await service.pullLatestCreatedTokensByNameOrSymbol('MISSING');
      now += 10_000;
      await service.pullLatestCreatedTokensByNameOrSymbol('MISSING');
      now += 5_000;
      await service.pullLatestCreatedTokensByNameOrSymbol('MISSING');

      expect(limits()).toEqual(['100', '1']);
    });

    it('refetches the page when a newer call appears', async () => {
      await service.pullLatestCreatedTokensByNameOrSymbol('NEW');
      serveCalls([call('th_3', 'NEW'), call('th_2', 'OLDER')]);
      now += 10_000;

      await expect(
        service.pullLatestCreatedTokensByNameOrSymbol('NEW'),
      ).resolves.toEqual({ create_tx_hash: 'th_3' });
      expect(limits()).toEqual(['100', '1', '100']);
    });

    it('does not remember a failed fetch', async () => {
      (fetchJson as jest.Mock).mockRejectedValueOnce(new Error('mdw down'));
      jest.spyOn((service as any).logger, 'error').mockImplementation();

      await expect(
        service.pullLatestCreatedTokensByNameOrSymbol('OLDER'),
      ).resolves.toBeNull();
      await expect(
        service.pullLatestCreatedTokensByNameOrSymbol('OLDER'),
      ).resolves.toEqual({ create_tx_hash: 'th_2' });

      expect(limits()).toEqual(['100', '100']);
    });

    it('creates the token for a listed name', async () => {
      await expect(
        service.pullLatestCreatedTokensByNameOrSymbol('OLDEST'),
      ).resolves.toEqual({ create_tx_hash: 'th_1' });

      expect(service.createTokenFromRawTransaction).toHaveBeenCalledWith(
        call('th_1', 'OLDEST'),
      );
    });
  });

  describe('lookup by name or symbol', () => {
    const lookupQueryBuilder = () => {
      const qb = {
        where: jest.fn().mockReturnThis(),
        orWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(null),
      };
      tokensRepository.createQueryBuilder = jest.fn().mockReturnValue(qb);
      return qb;
    };

    it('folds the input so /tokens/привет resolves like /tokens/ПРИВЕТ', async () => {
      const qb = lookupQueryBuilder();

      await service.findByNameOrSymbol('привет');

      // The column stays bare so the btree index on name/symbol is still used;
      // it is the caller's input that gets folded onto the stored symbol.
      expect(qb.where).toHaveBeenCalledWith('token.name = :name', {
        name: 'ПРИВЕТ',
      });
      expect(qb.orWhere).toHaveBeenCalledWith('token.symbol = :name', {
        name: 'ПРИВЕТ',
      });
    });

    it('leaves caseless symbols untouched', async () => {
      const qb = lookupQueryBuilder();

      await service.findByNameOrSymbol('汉字');

      expect(qb.where).toHaveBeenCalledWith('token.name = :name', {
        name: '汉字',
      });
    });

    it('keeps address matching case-sensitive, since base58 is', async () => {
      const qb = lookupQueryBuilder();

      await service.findByAddress('ct_Sale');

      // Addresses must NOT be folded — base58 is case-significant.
      expect(qb.where).toHaveBeenCalledWith('token.address = :address', {
        address: 'ct_Sale',
      });
      expect(qb.orWhere).toHaveBeenCalledWith('token.sale_address = :address', {
        address: 'ct_Sale',
      });
      // ...while the name/symbol branches of the same query are folded.
      expect(qb.orWhere).toHaveBeenCalledWith('token.name = :symbol', {
        symbol: 'CT_SALE',
      });
    });
  });

  describe('SQL parameterization', () => {
    it('removes duplicated sale addresses in bounded batches', async () => {
      tokensRepository.query.mockResolvedValueOnce([{ ctid: '(0,1)' }]);

      await service.findAndRemoveDuplicatedTokensBaseSaleAddress();

      expect(tokensRepository.delete).toHaveBeenCalledWith({
        sale_address: expect.any(Object),
      });
      expect(tokensRepository.query).toHaveBeenCalledTimes(1);
      const [sql, params] = tokensRepository.query.mock.calls[0];
      expect(params).toEqual([500]);
      expect(sql).toContain('LIMIT $1');
      expect(sql).toContain('RETURNING ctid');
    });

    it('findByAddress attaches performance and the persisted rank', async () => {
      const qb = {
        where: jest.fn().mockReturnThis(),
        orWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue({
          sale_address: 'ct_sale',
          unlisted: false,
        }),
      };
      tokensRepository.createQueryBuilder = jest.fn().mockReturnValue(qb);
      tokensRepository.query.mockResolvedValue([
        { performance: { score: 42 }, rank: 4 },
      ]);

      const token = await service.findByAddress('ct_sale');

      expect(token).toEqual(
        expect.objectContaining({ rank: 4, performance: { score: 42 } }),
      );
      const [sql, params] = tokensRepository.query.mock.calls[0];
      expect(sql).not.toContain('RANK()');
      expect(sql).toContain('FROM token_rank');
      expect(params).toEqual(['ct_sale']);
    });

    it('findByAddress reports no rank for a token not placed yet', async () => {
      const qb = {
        where: jest.fn().mockReturnThis(),
        orWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue({
          sale_address: 'ct_sale',
          unlisted: false,
        }),
      };
      tokensRepository.createQueryBuilder = jest.fn().mockReturnValue(qb);
      tokensRepository.query.mockResolvedValue([
        { performance: null, rank: null },
      ]);

      const token = await service.findByAddress('ct_sale');

      expect(token?.['rank']).toBeUndefined();
    });
  });

  describe('queueTokenInfoPull', () => {
    it('passes the shadow comparison into the job', async () => {
      await service.queueTokenInfoPull('ct_sale', {
        lifo: true,
        shadowCompare: true,
      });

      expect(pullTokenInfoQueue.add).toHaveBeenCalledWith(
        { saleAddress: 'ct_sale', shadowCompare: true },
        {
          jobId: 'pullTokenInfo-ct_sale',
          lifo: true,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    });

    it('leaves the comparison out of the job when it is off', async () => {
      await service.queueTokenInfoPull('ct_sale');

      expect(pullTokenInfoQueue.add).toHaveBeenCalledWith(
        { saleAddress: 'ct_sale' },
        {
          jobId: 'pullTokenInfo-ct_sale',
          lifo: false,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    });
  });

  describe('queueTrendingScoresForSymbols', () => {
    it('enqueues one deduped, delayed job per normalized symbol', async () => {
      await service.queueTrendingScoresForSymbols(['alpha', 'ALPHA', ' beta ']);

      expect(updateTrendingScoresQueue.add).toHaveBeenCalledTimes(2);
      expect(updateTrendingScoresQueue.add).toHaveBeenCalledWith(
        { symbol: 'ALPHA' },
        expect.objectContaining({
          jobId: 'updateTrendingScores-ALPHA',
          delay: 5_000,
          removeOnComplete: true,
          removeOnFail: true,
        }),
      );
      expect(updateTrendingScoresQueue.add).toHaveBeenCalledWith(
        { symbol: 'BETA' },
        expect.objectContaining({ jobId: 'updateTrendingScores-BETA' }),
      );
    });

    it('does not enqueue anything for blank symbols', async () => {
      await service.queueTrendingScoresForSymbols(['', '   ']);

      expect(updateTrendingScoresQueue.add).not.toHaveBeenCalled();
    });

    it('configures retries so a transient failure does not permanently drop the recompute', async () => {
      await service.queueTrendingScoresForSymbols(['alpha']);

      expect(updateTrendingScoresQueue.add).toHaveBeenCalledWith(
        { symbol: 'ALPHA' },
        expect.objectContaining({
          attempts: 3,
          backoff: expect.objectContaining({ type: 'exponential' }),
        }),
      );
    });
  });
});
