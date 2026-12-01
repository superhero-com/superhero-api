import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PostsController } from './posts.controller';
import { paginate } from 'nestjs-typeorm-paginate';

jest.mock('nestjs-typeorm-paginate', () => ({
  paginate: jest.fn().mockResolvedValue({ items: [], meta: {} }),
}));

const popularPost = {
  id: 'post-popular',
  sender_address: 'ak_author',
  created_at: new Date().toISOString(),
  content: 'popular post',
  total_comments: 0,
};

function createPopularController(
  popularRankingService: object,
  hydratedPosts: object[] = [],
) {
  return new PostsController(
    {
      createQueryBuilder: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(hydratedPosts),
      }),
    } as any,
    {} as any,
    popularRankingService as any,
    {} as any,
    { getProfilesByAddresses: jest.fn().mockResolvedValue([]) } as any,
    {
      getCurrentFactory: jest.fn().mockResolvedValue({ collections: {} }),
      mapCollectionInfo: jest.fn().mockReturnValue(null),
    } as any,
    {} as any,
  );
}

describe('PostsController', () => {
  let controller: PostsController;
  let postRepository: {
    createQueryBuilder: jest.Mock;
  };
  let baseQueryBuilder: {
    leftJoin: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    select: jest.Mock;
    addSelect: jest.Mock;
    groupBy: jest.Mock;
    orderBy: jest.Mock;
    addOrderBy: jest.Mock;
    offset: jest.Mock;
    limit: jest.Mock;
    getRawMany: jest.Mock;
  };
  let emptyResultQueryBuilder: {
    where: jest.Mock;
  };
  let socialGraphService: {
    followingSubquery: jest.Mock;
  };

  beforeEach(() => {
    baseQueryBuilder = {
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      offset: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([]),
    };
    emptyResultQueryBuilder = {
      where: jest.fn().mockReturnThis(),
    };

    postRepository = {
      createQueryBuilder: jest
        .fn()
        .mockReturnValueOnce(baseQueryBuilder)
        .mockReturnValueOnce(emptyResultQueryBuilder),
    };
    socialGraphService = {
      followingSubquery: jest.fn().mockResolvedValue({
        sql: 'SELECT to_address FROM edges',
        params: { graphFollower: 'ak_viewer' },
      }),
    };

    controller = new PostsController(
      postRepository as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      socialGraphService as any,
    );
  });

  it('rejects a page below 1', async () => {
    await expect(
      controller.listAll(0, 100, 'created_at', 'DESC'),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects a limit above 100', async () => {
    await expect(
      controller.listAll(1, 101, 'created_at', 'DESC'),
    ).rejects.toThrow(BadRequestException);
  });

  // order_by lands in the ORDER BY expression verbatim, so anything outside
  // the allowlist would be injected SQL.
  it('rejects an order_by outside the allowlist', async () => {
    await expect(
      controller.listAll(1, 100, 'id)||(SELECT version()', 'DESC'),
    ).rejects.toThrow(BadRequestException);
    expect(baseQueryBuilder.addSelect).not.toHaveBeenCalled();
  });

  it('accepts the documented order_by values', async () => {
    await expect(
      controller.listAll(1, 100, 'total_comments', 'DESC'),
    ).resolves.toBeDefined();
  });

  it('rejects an order_direction outside ASC/DESC', async () => {
    await expect(
      controller.listAll(1, 100, 'created_at', 'asc' as any),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects an over-long search term', async () => {
    await expect(
      controller.listAll(1, 100, 'created_at', 'DESC', 'x'.repeat(101)),
    ).rejects.toThrow(BadRequestException);
  });

  it('applies search to post content and topic names', async () => {
    await controller.listAll(1, 100, 'created_at', 'DESC', 'governance');

    expect(baseQueryBuilder.andWhere).toHaveBeenCalledWith(
      '(post.content ILIKE :searchTerm OR topic.name ILIKE :searchTerm)',
      { searchTerm: '%governance%' },
    );
    expect(paginate).toHaveBeenCalledWith(emptyResultQueryBuilder, {
      page: 1,
      limit: 100,
    });
  });

  it.each([
    ['no filter', undefined, undefined],
    ['only blank topics', undefined, ' , '],
  ])('skips the topics join with %s', async (_name, search, topics) => {
    await controller.listAll(
      1,
      100,
      'created_at',
      'DESC',
      search,
      undefined,
      topics,
    );

    expect(baseQueryBuilder.leftJoin).not.toHaveBeenCalled();
    expect(baseQueryBuilder.groupBy).not.toHaveBeenCalled();
  });

  it.each([
    ['search', 'governance', undefined],
    ['topics', undefined, 'ae'],
  ])('joins and groups topics with %s', async (_name, search, topics) => {
    await controller.listAll(
      1,
      100,
      'created_at',
      'DESC',
      search,
      undefined,
      topics,
    );

    expect(baseQueryBuilder.leftJoin).toHaveBeenCalledWith(
      'post.topics',
      'topic',
    );
    expect(baseQueryBuilder.groupBy).toHaveBeenCalledWith('post.id');
  });

  const listByTopic = (topic: string) =>
    controller.listAll(
      1,
      100,
      'created_at',
      'DESC',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      topic,
    );

  it('filters an exact topic with a semi-join instead of the topics join', async () => {
    await listByTopic('AeTernity');

    expect(baseQueryBuilder.andWhere).toHaveBeenCalledWith(expect.any(String), {
      exactTopic: 'aeternity',
    });
    expect(baseQueryBuilder.leftJoin).not.toHaveBeenCalled();
    expect(baseQueryBuilder.groupBy).not.toHaveBeenCalled();
  });

  it('breaks created_at ties by id for an exact topic', async () => {
    await listByTopic('aeternity');

    expect(baseQueryBuilder.orderBy).toHaveBeenCalledWith(
      'order_value',
      'DESC',
    );
    expect(baseQueryBuilder.addOrderBy).toHaveBeenCalledWith('post.id', 'DESC');
  });

  it('leaves the order of the other lists unchanged', async () => {
    await controller.listAll(1, 100, 'created_at', 'DESC');

    expect(baseQueryBuilder.addOrderBy).not.toHaveBeenCalled();
  });

  it('uses all-time ranking for popular posts and ignores legacy window queries', async () => {
    const popularRankingService = {
      getPopularPostsPage: jest.fn().mockResolvedValue({
        items: [popularPost],
        totalItems: 1,
      }),
    };
    const popularController = createPopularController(popularRankingService, [
      popularPost,
    ]);

    await popularController.popular({
      page: 1,
      limit: 20,
      window: '24h',
    } as any);

    expect(popularRankingService.getPopularPostsPage).toHaveBeenCalledWith(
      'all',
      20,
      0,
      undefined,
      expect.any(Object),
      undefined,
    );
  });

  it('builds popular debug entries from the items it returns', async () => {
    const popularRankingService = {
      getPopularPostsPage: jest.fn().mockResolvedValue({
        items: [popularPost],
        totalItems: 1,
      }),
      explain: jest.fn((items: Array<{ id: string }>) =>
        items.map((item) => ({ id: item.id })),
      ),
    };
    const popularController = createPopularController(popularRankingService, [
      popularPost,
    ]);

    const response = await popularController.popular({
      page: 1,
      limit: 20,
      debug: 1,
      comments: 'high',
      language: 'en',
    } as any);

    expect(popularRankingService.explain).toHaveBeenCalledWith(
      [popularPost],
      expect.objectContaining({ comments: 'high' }),
    );
    expect(response.debug).toEqual([{ id: 'post-popular' }]);
    expect(response.items.map((item: { id: string }) => item.id)).toEqual([
      'post-popular',
    ]);
  });

  it('limits the posts list to accounts the viewer follows', async () => {
    await controller.listAll(
      1,
      100,
      'created_at',
      'DESC',
      undefined,
      undefined,
      undefined,
      undefined,
      'ak_viewer',
    );

    expect(socialGraphService.followingSubquery).toHaveBeenCalledWith(
      'ak_viewer',
    );
    expect(baseQueryBuilder.andWhere).toHaveBeenCalledWith(
      'post.sender_address IN (SELECT to_address FROM edges)',
      { graphFollower: 'ak_viewer' },
    );
  });

  it('fails the followed_by list while the social graph is unavailable', async () => {
    socialGraphService.followingSubquery.mockRejectedValue(
      new ServiceUnavailableException('Social graph projection is not ready'),
    );

    await expect(
      controller.listAll(
        1,
        100,
        'created_at',
        'DESC',
        undefined,
        undefined,
        undefined,
        undefined,
        'ak_viewer',
      ),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(postRepository.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('forwards the language filter to popular ranking', async () => {
    const popularRankingService = {
      getPopularPostsPage: jest.fn().mockResolvedValue({
        items: [],
        totalItems: 0,
      }),
    };
    const popularController = createPopularController(popularRankingService);

    await popularController.popular({
      page: 1,
      limit: 20,
      language: 'zh',
    } as any);

    expect(popularRankingService.getPopularPostsPage).toHaveBeenCalledWith(
      'all',
      20,
      0,
      undefined,
      expect.any(Object),
      'zh',
    );
  });

  it('rejects a language outside the allowed set', async () => {
    await expect(
      controller.listAll(
        1,
        100,
        'created_at',
        'DESC',
        undefined,
        undefined,
        undefined,
        'jp',
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('applies the language filter to the posts list query', async () => {
    await controller.listAll(
      1,
      100,
      'created_at',
      'DESC',
      undefined,
      undefined,
      undefined,
      'ar',
    );

    expect(baseQueryBuilder.andWhere).toHaveBeenCalledWith(
      'post.language = :language',
      { language: 'ar' },
    );
  });

  // paginate() offsets by (page - 1) * limit without clamping, so an
  // unguarded page below 1 reaches Postgres as a negative OFFSET.
  describe('getComments pagination guards', () => {
    it('rejects a page below 1', async () => {
      await expect(controller.getComments('post-1', 0, 50)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects a limit above 100', async () => {
      await expect(controller.getComments('post-1', 1, 101)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects an order_direction outside ASC/DESC', async () => {
      await expect(
        controller.getComments('post-1', 1, 50, 'asc' as any),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('trend mention performance', () => {
    const attachTrendMentions = (
      items: Array<{ id: string; content: string }>,
      tokens: Array<Record<string, any>>,
      collections: Record<string, any> = {},
    ) => {
      const tokenQueryBuilder = {
        leftJoinAndMapOne: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(tokens),
      };
      const tokenRepository = {
        createQueryBuilder: jest.fn().mockReturnValue(tokenQueryBuilder),
      };
      // Faithful stand-in for CommunityFactoryService.mapCollectionInfo so the
      // resolved collection badge reflects the real lookup behaviour.
      const communityFactoryService = {
        getCurrentFactory: jest.fn().mockResolvedValue({ collections }),
        mapCollectionInfo: jest.fn((factory, collectionId) => {
          const collection = collectionId
            ? factory?.collections?.[collectionId]
            : undefined;
          return collection
            ? {
                id: collection.id,
                name: collection.name,
                description: collection.description,
                allowed_name_length: collection.allowed_name_length,
              }
            : null;
        }),
      };
      const trendController = new PostsController(
        {} as any,
        tokenRepository as any,
        {} as any,
        {} as any,
        {} as any,
        communityFactoryService as any,
        {} as any,
      );

      return {
        tokenQueryBuilder,
        run: () =>
          (trendController as any).attachTrendMentionsPerformance(items),
      };
    };

    it('resolves a hashtag naming a token from a non-Latin collection', async () => {
      const items = [{ id: 'post-1', content: 'accumulating #汉字 早期' }];
      const { tokenQueryBuilder, run } = attachTrendMentions(items, [
        { symbol: '汉字', sale_address: 'ct_chinese', performance: { pct: 1 } },
      ]);

      await run();

      expect(tokenQueryBuilder.andWhere).toHaveBeenCalledWith(
        'UPPER(token.symbol) IN (:...names)',
        { names: ['汉字'] },
      );
      expect((items[0] as any).trend_mentions).toEqual([
        {
          name: '汉字',
          sale_address: 'ct_chinese',
          collection_info: null,
          performance: { pct: 1 },
        },
      ]);
    });

    it('resolves a lowercase Cyrillic hashtag onto the uppercase symbol', async () => {
      const items = [{ id: 'post-2', content: 'держим #привет' }];
      const { tokenQueryBuilder, run } = attachTrendMentions(items, [
        { symbol: 'ПРИВЕТ', sale_address: 'ct_russian', performance: null },
      ]);

      await run();

      expect(tokenQueryBuilder.andWhere).toHaveBeenCalledWith(
        'UPPER(token.symbol) IN (:...names)',
        { names: ['ПРИВЕТ'] },
      );
      expect((items[0] as any).trend_mentions).toEqual([
        {
          name: 'ПРИВЕТ',
          sale_address: 'ct_russian',
          collection_info: null,
          performance: null,
        },
      ]);
    });

    it('resolves Latin and non-Latin hashtags in the same post', async () => {
      const items = [{ id: 'post-3', content: 'swapping #WORDS-1 for #汉字' }];
      const { run } = attachTrendMentions(items, [
        { symbol: 'WORDS-1', sale_address: 'ct_words', performance: null },
        { symbol: '汉字', sale_address: 'ct_chinese', performance: null },
      ]);

      await run();

      expect((items[0] as any).trend_mentions).toEqual([
        {
          name: 'WORDS-1',
          sale_address: 'ct_words',
          collection_info: null,
          performance: null,
        },
        {
          name: '汉字',
          sale_address: 'ct_chinese',
          collection_info: null,
          performance: null,
        },
      ]);
    });

    it('reports a mention with no matching token as an unresolved trend', async () => {
      const items = [{ id: 'post-4', content: 'hyping #汉字' }];
      const { run } = attachTrendMentions(items, []);

      await run();

      expect((items[0] as any).trend_mentions).toEqual([
        {
          name: '汉字',
          sale_address: null,
          collection_info: null,
          performance: null,
        },
      ]);
    });

    it('attaches resolved collection metadata to a mentioned token', async () => {
      const items = [{ id: 'post-5', content: 'buying #汉字' }];
      const collectionId = '汉字-ak_deployer';
      const { run } = attachTrendMentions(
        items,
        [
          {
            symbol: '汉字',
            sale_address: 'ct_chinese',
            collection: collectionId,
            performance: null,
          },
        ],
        {
          [collectionId]: {
            id: collectionId,
            name: '汉字',
            description: 'Chinese collection',
            allowed_name_length: '20',
          },
        },
      );

      await run();

      expect((items[0] as any).trend_mentions).toEqual([
        {
          name: '汉字',
          sale_address: 'ct_chinese',
          collection_info: {
            id: collectionId,
            name: '汉字',
            description: 'Chinese collection',
            allowed_name_length: '20',
          },
          performance: null,
        },
      ]);
    });
  });
});
