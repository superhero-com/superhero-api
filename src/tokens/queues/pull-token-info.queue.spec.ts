import BigNumber from 'bignumber.js';
import { PullTokenInfoQueue } from './pull-token-info.queue';

describe('PullTokenInfoQueue', () => {
  const saleAddress = 'ct_sale' as any;
  let holdersQueue: { add: jest.Mock };
  let tokenService: { getToken: jest.Mock; syncTokenPrice: jest.Mock };
  let processor: PullTokenInfoQueue;

  const run = async (
    stored: { total_supply: string; holders_count: number } | null,
    live: { total_supply?: BigNumber } | undefined,
  ) => {
    tokenService.getToken.mockResolvedValue(
      stored && {
        sale_address: saleAddress,
        holders_count: stored.holders_count,
        total_supply: new BigNumber(stored.total_supply),
      },
    );
    tokenService.syncTokenPrice.mockResolvedValue(live);
    await processor.process({ data: { saleAddress } } as any);
  };

  beforeEach(() => {
    holdersQueue = { add: jest.fn().mockResolvedValue(undefined) };
    tokenService = { getToken: jest.fn(), syncTokenPrice: jest.fn() };
    processor = new PullTokenInfoQueue(
      holdersQueue as any,
      tokenService as any,
    );
  });

  it('skips the holders sync for a token with no supply and no holders', async () => {
    await run(
      { total_supply: '0', holders_count: 0 },
      { total_supply: new BigNumber(0) },
    );

    expect(tokenService.syncTokenPrice).toHaveBeenCalled();
    expect(holdersQueue.add).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the live supply is positive',
      { total_supply: '0', holders_count: 0 },
      { total_supply: new BigNumber(5) },
    ],
    [
      'only the live read says zero (a failed read also returns 0)',
      { total_supply: '5', holders_count: 0 },
      { total_supply: new BigNumber(0) },
    ],
    [
      'stored holders must be pruned',
      { total_supply: '0', holders_count: 2 },
      { total_supply: new BigNumber(0) },
    ],
    [
      'the price sync failed',
      { total_supply: '0', holders_count: 0 },
      undefined,
    ],
    [
      'the price sync read no supply',
      { total_supply: '0', holders_count: 0 },
      {},
    ],
    ['the token is unknown', null, undefined],
  ])('queues the holders sync when %s', async (_case, stored, live) => {
    await run(stored, live);

    expect(holdersQueue.add).toHaveBeenCalledWith(
      { saleAddress },
      expect.objectContaining({ jobId: `syncTokenHolders-${saleAddress}` }),
    );
  });
});
