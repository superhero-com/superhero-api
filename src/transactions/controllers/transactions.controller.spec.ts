import { CommunityFactoryService } from '@/ae/community-factory.service';
import { TokensService } from '@/tokens/tokens.service';
import { INestApplication, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { paginate, Pagination } from 'nestjs-typeorm-paginate';
import request from 'supertest';
import { Repository } from 'typeorm';
import { Transaction } from '../entities/transaction.entity';
import { TransactionsController } from './transactions.controller';

jest.mock('nestjs-typeorm-paginate', () => ({
  paginate: jest.fn(),
}));
jest.mock('@/ae/community-factory.service');

describe('TransactionsController', () => {
  let controller: TransactionsController;
  let transactionsRepository: Repository<Transaction>;
  let tokenService: TokensService;
  let communityFactoryService: CommunityFactoryService;
  let module: TestingModule;

  beforeEach(async () => {
    (paginate as jest.Mock).mockReset();

    module = await Test.createTestingModule({
      controllers: [TransactionsController],
      providers: [
        {
          provide: getRepositoryToken(Transaction),
          useClass: Repository,
        },
        {
          provide: TokensService,
          useValue: {
            lookupToken: jest.fn().mockResolvedValue({
              id: 1,
              address: 'test_token',
              sale_address: 'test_sale_address',
            }),
          },
        },
        {
          provide: CommunityFactoryService,
          useValue: {
            getCurrentFactory: jest
              .fn()
              .mockResolvedValue({ address: 'test_factory' }),
          },
        },
      ],
    }).compile();

    controller = module.get<TransactionsController>(TransactionsController);
    transactionsRepository = module.get<Repository<Transaction>>(
      getRepositoryToken(Transaction),
    );
    tokenService = module.get<TokensService>(TokensService);
    communityFactoryService = module.get<CommunityFactoryService>(
      CommunityFactoryService,
    );
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('listTransactions', () => {
    it('should return paginated transactions', async () => {
      const mockPagination: Pagination<Transaction> = {
        items: [{ id: 1, tx_hash: 'test_hash' } as unknown as Transaction],
        meta: {
          totalItems: 1,
          itemCount: 1,
          itemsPerPage: 10,
          totalPages: 1,
          currentPage: 1,
        },
      };

      (paginate as jest.Mock).mockResolvedValue(mockPagination);
      jest.spyOn(transactionsRepository, 'createQueryBuilder').mockReturnValue({
        orderBy: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        leftJoinAndMapOne: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([mockPagination.items, 1]),
      } as any);

      const result = await controller.listTransactions(
        'test_token',
        'test_account',
      );
      expect(result).toEqual(mockPagination);
      expect(paginate).toHaveBeenCalled();
    });

    it('gives included tokens their rank from token_rank', async () => {
      const placed = { sale_address: 'ct_1' };
      const unplaced = { sale_address: 'ct_2' };
      const mockPagination = {
        items: [
          { tx_hash: 'th_1', token: placed },
          { tx_hash: 'th_2', token: unplaced },
          { tx_hash: 'th_3', token: null },
        ],
        meta: {},
      };
      (paginate as jest.Mock).mockResolvedValue(mockPagination);
      jest.spyOn(transactionsRepository, 'createQueryBuilder').mockReturnValue({
        orderBy: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        leftJoinAndMapOne: jest.fn().mockReturnThis(),
      } as any);
      const query = jest
        .fn()
        .mockResolvedValue([{ sale_address: 'ct_1', rank: 3 }]);
      (transactionsRepository as any).manager = { query };

      await controller.listTransactions(undefined, undefined, 'token');

      expect(query).toHaveBeenCalledWith(expect.any(String), [
        ['ct_1', 'ct_2'],
      ]);
      expect(placed).toHaveProperty('rank', 3);
      expect(unplaced).toHaveProperty('rank', 2147483647);
    });

    it('should use a plain leftJoin (not leftJoinAndSelect) for the default listing', async () => {
      const mockPagination: Pagination<Transaction> = {
        items: [{ id: 1, tx_hash: 'test_hash' } as unknown as Transaction],
        meta: {
          totalItems: 1,
          itemCount: 1,
          itemsPerPage: 100,
          totalPages: 1,
          currentPage: 1,
        },
      };
      (paginate as jest.Mock).mockResolvedValue(mockPagination);
      const queryBuilder = {
        orderBy: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        leftJoinAndMapOne: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([mockPagination.items, 1]),
      };
      jest
        .spyOn(transactionsRepository, 'createQueryBuilder')
        .mockReturnValue(queryBuilder as any);

      const result = await controller.listTransactions();

      expect(result).toEqual(mockPagination);
      expect(queryBuilder.leftJoin).toHaveBeenCalledWith(
        'token',
        'token',
        'token.sale_address = transactions.sale_address',
      );
      expect(queryBuilder.leftJoinAndSelect).not.toHaveBeenCalled();
      expect(queryBuilder.leftJoinAndMapOne).not.toHaveBeenCalled();
    });

    it('should return an empty page when token lookup returns null', async () => {
      jest
        .spyOn(tokenService, 'lookupToken')
        .mockResolvedValueOnce(null as any);
      const createQueryBuilderSpy = jest
        .spyOn(transactionsRepository, 'createQueryBuilder')
        .mockReturnValue({
          orderBy: jest.fn().mockReturnThis(),
          leftJoin: jest.fn().mockReturnThis(),
          leftJoinAndMapOne: jest.fn().mockReturnThis(),
          leftJoinAndSelect: jest.fn().mockReturnThis(),
        } as any);

      const result = await controller.listTransactions('missing_token');

      expect(result).toEqual({
        items: [],
        meta: {
          totalItems: 0,
          itemCount: 0,
          itemsPerPage: 100,
          totalPages: 0,
          currentPage: 1,
        },
      });
      expect(createQueryBuilderSpy).toHaveBeenCalled();
      expect(paginate).not.toHaveBeenCalled();
    });

    it('should return an empty page when token lookup throws', async () => {
      jest
        .spyOn(tokenService, 'lookupToken')
        .mockRejectedValueOnce(new Error('invalid token'));
      jest.spyOn(transactionsRepository, 'createQueryBuilder').mockReturnValue({
        orderBy: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        leftJoinAndMapOne: jest.fn().mockReturnThis(),
      } as any);

      const result = await controller.listTransactions('invalid_token');

      expect(result).toEqual({
        items: [],
        meta: {
          totalItems: 0,
          itemCount: 0,
          itemsPerPage: 100,
          totalPages: 0,
          currentPage: 1,
        },
      });
      expect(paginate).not.toHaveBeenCalled();
    });

    describe('page and limit over HTTP', () => {
      let app: INestApplication;
      const get = (query = '') =>
        request(app.getHttpServer()).get(`/transactions${query}`);

      beforeEach(async () => {
        app = module.createNestApplication({ logger: false });
        await app.init();
      });

      afterEach(async () => {
        await app.close();
      });

      it('defaults to page 1 and a limit at the cap', async () => {
        (paginate as jest.Mock).mockResolvedValue({ items: [], meta: {} });
        jest
          .spyOn(transactionsRepository, 'createQueryBuilder')
          .mockReturnValue({
            orderBy: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            leftJoin: jest.fn().mockReturnThis(),
          } as any);

        await get().expect(200);

        expect(paginate).toHaveBeenCalledWith(expect.anything(), {
          page: 1,
          limit: 100,
        });
      });

      it('rejects an out-of-range page or limit before any lookup', async () => {
        const createQueryBuilder = jest.spyOn(
          transactionsRepository,
          'createQueryBuilder',
        );

        for (const query of [
          'limit=101',
          'limit=10000000',
          'limit=0',
          'limit=-1',
          'page=0',
        ]) {
          await get(`?${query}`).expect(400);
          await get(`?token_address=test_token&${query}`).expect(400);
        }
        expect(createQueryBuilder).not.toHaveBeenCalled();
        expect(tokenService.lookupToken).not.toHaveBeenCalled();
        expect(
          communityFactoryService.getCurrentFactory,
        ).not.toHaveBeenCalled();
        expect(paginate).not.toHaveBeenCalled();
      });
    });
  });

  describe('getTransactionByHash', () => {
    it('should return a transaction by hash', async () => {
      const mockTransaction = {
        id: 1,
        tx_hash: 'test_hash',
      } as unknown as Transaction;
      jest.spyOn(transactionsRepository, 'createQueryBuilder').mockReturnValue({
        where: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue(mockTransaction),
      } as any);

      const result = await controller.getTransactionByHash('test_hash');
      expect(result).toEqual(mockTransaction);
    });

    it('throws NotFoundException for a hash that is not indexed', async () => {
      jest.spyOn(transactionsRepository, 'createQueryBuilder').mockReturnValue({
        where: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue(null),
      } as any);

      await expect(
        controller.getTransactionByHash('th_unindexed'),
      ).rejects.toThrow(
        new NotFoundException('Transaction with hash th_unindexed not found'),
      );
    });
  });
});
