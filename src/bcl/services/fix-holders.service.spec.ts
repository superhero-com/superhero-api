import { FixHoldersService } from './fix-holders.service';

describe('FixHoldersService.checkTokensWithoutHolders', () => {
  it('re-checks only zero-holder tokens that have supply', async () => {
    const queryBuilder = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([{ sale_address: 'ct_sale' }]),
    };
    const holdersQueue = { add: jest.fn().mockResolvedValue(undefined) };
    const service = new FixHoldersService(
      { createQueryBuilder: jest.fn(() => queryBuilder) } as any,
      {} as any,
      holdersQueue as any,
    );

    await service.checkTokensWithoutHolders();

    expect(queryBuilder.where).toHaveBeenCalledWith(
      'token.holders_count = :holdersCount',
      { holdersCount: 0 },
    );
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      'token.total_supply > 0',
    );
    expect(holdersQueue.add).toHaveBeenCalledTimes(1);
  });
});
