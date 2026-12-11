import { ACTIVE_NETWORK } from '@/configs/network';
import { fetchJson } from '@/utils/common';
import {
  collectAddresses,
  TokenTouchScanService,
} from './token-touch-scan.service';

jest.mock('@/utils/common', () => ({
  ...jest.requireActual('@/utils/common'),
  fetchJson: jest.fn(),
}));

const MDW = ACTIVE_NETWORK.middlewareUrl;
const SALE = 'ct_2wEvVfZRphqiMqnF4YkdHPzApeJC4VmzyCeKFueNAoRqdN9Vy';
const AEX9 = 'ct_dsa6octVEHPcm7wRszK6VAjPp1FTqMWa7sBFdxQ9jBT35j6VW';
const CALLER = 'ak_2MCVhgx8jReW332W95fYK6QqcMvjwjS2sZm1g8M96ytu7x4oT4';
const ROUTER = 'ct_25cqTw85wkF5cbcozmHHUCuybnfH9WaRZXSgEcNNXG9LsCJWTN';

describe('collectAddresses', () => {
  it('finds ids in calls, return values, event logs and wrapped txs', () => {
    const found = new Set<string>();

    collectAddresses(
      [
        {
          hash: 'th_x',
          tx: {
            type: 'PayingForTx',
            payer_id: 'ak_payer1',
            tx: {
              tx: {
                type: 'ContractCallTx',
                caller_id: CALLER,
                contract_id: ROUTER,
                arguments: [{ type: 'string', value: `WORDS-${CALLER}` }],
                return: { value: [{ type: 'contract', value: SALE }] },
                log: [{ address: AEX9, topics: ['123'], data: 'cb_x' }],
              },
            },
          },
        },
        { tx: { type: 'SpendTx', recipient_id: 'nm_name', amount: 1 } },
      ],
      found,
    );

    expect([...found].sort()).toEqual(
      [CALLER, ROUTER, SALE, AEX9, 'ak_payer1'].sort(),
    );
  });

  it('skips strings longer than any id', () => {
    const found = new Set<string>();
    const longest = `ct_${'2'.repeat(50)}`;
    const zeroKey = 'ak_11111111111111111111111111111111273Yts';

    collectAddresses(
      {
        arguments: [`${longest}2`, longest, zeroKey].map((value) => ({
          value,
        })),
      },
      found,
    );

    expect([...found].sort()).toEqual([longest, zeroKey].sort());
  });
});

describe('TokenTouchScanService', () => {
  let service: TokenTouchScanService;
  let tokenRefreshState: { markTouched: jest.Mock };

  const page = (data: unknown[], next: string | null = null) => ({
    data,
    next,
  });

  beforeEach(() => {
    (fetchJson as jest.Mock).mockReset();
    tokenRefreshState = { markTouched: jest.fn().mockResolvedValue(2) };
    service = new TokenTouchScanService(tokenRefreshState as any);
    jest.spyOn(service as any, 'wait').mockResolvedValue(undefined);
    jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
  });

  it('reads every page of the range and marks the tokens they name', async () => {
    (fetchJson as jest.Mock)
      .mockResolvedValueOnce(
        page(
          [{ tx: { contract_id: SALE, caller_id: CALLER } }],
          '/v3/transactions?cursor=2&direction=forward&limit=100&scope=gen%3A900-1000',
        ),
      )
      .mockResolvedValueOnce(page([{ tx: { log: [{ address: AEX9 }] } }]));

    const result = await service.scan(900, 1000);

    const first = new URL((fetchJson as jest.Mock).mock.calls[0][0]);
    expect(first.href.startsWith(`${MDW}/v3/transactions?`)).toBe(true);
    expect(Object.fromEntries(first.searchParams)).toEqual({
      direction: 'forward',
      limit: '100',
      scope: 'gen:900-1000',
    });
    expect((fetchJson as jest.Mock).mock.calls[1][0]).toBe(
      `${MDW}/v3/transactions?cursor=2&direction=forward&limit=100&scope=gen%3A900-1000`,
    );
    expect(tokenRefreshState.markTouched).toHaveBeenCalledTimes(1);
    expect([...tokenRefreshState.markTouched.mock.calls[0][0]].sort()).toEqual(
      [SALE, CALLER, AEX9].sort(),
    );
    expect(result).toEqual({
      complete: true,
      pages: 2,
      addresses: 3,
      marked: 2,
    });
  });

  it('retries a failed page', async () => {
    (fetchJson as jest.Mock)
      .mockRejectedValueOnce(new Error('502'))
      .mockResolvedValueOnce(page([{ tx: { contract_id: SALE } }]));

    const result = await service.scan(1, 2);

    expect(result.complete).toBe(true);
    expect(fetchJson).toHaveBeenCalledTimes(2);
  });

  it('is incomplete when a page keeps failing, but stores the marks it has', async () => {
    (fetchJson as jest.Mock)
      .mockResolvedValueOnce(
        page([{ tx: { contract_id: SALE } }], '/v3/transactions?cursor=2'),
      )
      .mockRejectedValue(new Error('502'));

    const result = await service.scan(1, 2);

    expect(result.complete).toBe(false);
    expect(result.pages).toBe(1);
    expect(tokenRefreshState.markTouched).toHaveBeenCalledWith([SALE]);
  });

  it.each([
    ['a page has no data', { error: 'boom' }],
    [
      'the cursor leaves the middleware',
      page([], 'https://evil.test/v3/transactions?cursor=2'),
    ],
  ])('is incomplete when %s', async (_case, response) => {
    (fetchJson as jest.Mock).mockResolvedValue(response);

    const result = await service.scan(1, 2);

    expect(result.complete).toBe(false);
  });

  it('is incomplete when the marks cannot be stored', async () => {
    (fetchJson as jest.Mock).mockResolvedValue(
      page([{ tx: { contract_id: SALE } }]),
    );
    tokenRefreshState.markTouched.mockRejectedValue(new Error('db down'));

    const result = await service.scan(1, 2);

    expect(result.complete).toBe(false);
  });

  describe('with a flush size of 2', () => {
    beforeEach(() => {
      jest.replaceProperty(
        TokenTouchScanService as any,
        'FLUSH_AT_ADDRESSES',
        2,
      );
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('flushes marks while scanning a long range', async () => {
      (fetchJson as jest.Mock)
        .mockResolvedValueOnce(
          page(
            [{ tx: { contract_id: SALE, caller_id: CALLER } }],
            '/v3/transactions?cursor=2',
          ),
        )
        .mockResolvedValueOnce(page([{ tx: { contract_id: AEX9 } }]));

      const result = await service.scan(1, 2);

      const batches = tokenRefreshState.markTouched.mock.calls.map(([batch]) =>
        [...batch].sort(),
      );
      expect(batches).toEqual([[SALE, CALLER].sort(), [AEX9]]);
      // Stored before the next page is read, not only at the end.
      expect(
        tokenRefreshState.markTouched.mock.invocationCallOrder[0],
      ).toBeLessThan((fetchJson as jest.Mock).mock.invocationCallOrder[1]);
      expect(result).toMatchObject({ complete: true, addresses: 3, marked: 4 });
    });

    // The size check runs only after a page, and anyone can fill one page.
    it('marks a page with more ids than the flush size in slices', async () => {
      const ids = [SALE, AEX9, CALLER, ROUTER, 'ak_payer1'];
      (fetchJson as jest.Mock).mockResolvedValueOnce(
        page([{ tx: { arguments: ids.map((value) => ({ value })) } }]),
      );

      const result = await service.scan(1, 2);

      const batches = tokenRefreshState.markTouched.mock.calls.map(
        ([batch]) => batch,
      );
      expect(batches.map((batch) => batch.length)).toEqual([2, 2, 1]);
      expect(batches.flat().sort()).toEqual([...ids].sort());
      expect(result).toEqual({
        complete: true,
        pages: 1,
        addresses: 5,
        marked: 6,
      });
    });

    // A failed slice keeps its ids for the final flush, without recounting
    // the slices already stored.
    it('retries only the unstored ids after a failed slice', async () => {
      const ids = [SALE, AEX9, CALLER];
      (fetchJson as jest.Mock).mockResolvedValueOnce(
        page([{ tx: { arguments: ids.map((value) => ({ value })) } }]),
      );
      tokenRefreshState.markTouched
        .mockResolvedValueOnce(2)
        .mockRejectedValueOnce(new Error('db down'));

      const result = await service.scan(1, 2);

      const batches = tokenRefreshState.markTouched.mock.calls.map(
        ([batch]) => batch,
      );
      expect(batches).toHaveLength(3);
      expect(batches[2]).toEqual(batches[1]);
      expect(batches[0].concat(batches[2]).sort()).toEqual([...ids].sort());
      expect(result).toEqual({
        complete: false,
        pages: 1,
        addresses: 3,
        marked: 4,
      });
    });
  });

  it('reads the middleware height', async () => {
    (fetchJson as jest.Mock).mockResolvedValue({ mdw_height: 1394539 });

    await expect(service.middlewareHeight()).resolves.toBe(1394539);
    expect(fetchJson).toHaveBeenCalledWith(`${MDW}/v3/status`);
  });

  it('rejects a status without a height', async () => {
    (fetchJson as jest.Mock).mockResolvedValue({});

    await expect(service.middlewareHeight()).rejects.toThrow('mdw_height');
  });

  // The height becomes the scan checkpoint and a gen: scope bound.
  it.each([0, -1, 1.5, '1394539', null])(
    'rejects a mdw_height of %p',
    async (height) => {
      (fetchJson as jest.Mock).mockResolvedValue({ mdw_height: height });

      await expect(service.middlewareHeight()).rejects.toThrow('mdw_height');
    },
  );
});
