import { ACTIVE_NETWORK } from '@/configs/network';
import { fetchJson } from '@/utils/common';
import { FastPullTokensService } from './fast-pull-tokens.service';

jest.mock('@/utils/common', () => ({
  ...jest.requireActual('@/utils/common'),
  fetchJson: jest.fn(),
}));

const FACTORY = 'ct_factory';

const build = () => {
  const tokensService = {
    createTokenFromRawTransaction: jest
      .fn()
      .mockResolvedValue({ sale_address: 'ct_sale' }),
    storeCreateTransaction: jest.fn(),
    queueTokenInfoPull: jest.fn().mockResolvedValue(undefined),
  };
  const communityFactoryService = {
    getCurrentFactory: jest.fn().mockResolvedValue({ address: FACTORY }),
  };
  const transactionService = { saveTransaction: jest.fn() };
  const syncStateRepository = {
    findOne: jest.fn().mockResolvedValue({ tip_height: 1000 }),
  };
  const holdersQueue = {
    name: 'sync-token-holders',
    clean: jest.fn().mockResolvedValue([]),
    empty: jest.fn().mockResolvedValue(undefined),
  };
  const infoQueue = {
    name: 'pull-token-price',
    clean: jest.fn().mockResolvedValue([]),
    empty: jest.fn().mockResolvedValue(undefined),
    addBulk: jest.fn().mockResolvedValue([]),
  };
  const tokenRefreshState = {
    scannedHeight: jest.fn().mockResolvedValue(1000),
    setScannedHeight: jest.fn().mockResolvedValue(undefined),
    clearScannedHeight: jest.fn().mockResolvedValue(undefined),
    mark: jest.fn().mockResolvedValue(1),
    markAll: jest.fn().mockResolvedValue(3),
    markSlice: jest.fn().mockResolvedValue(5),
    countMarks: jest.fn().mockResolvedValue(4),
    markedSaleAddresses: jest.fn().mockResolvedValue([]),
    takeShadowHits: jest.fn().mockResolvedValue([]),
    clearShadowHits: jest.fn().mockResolvedValue(undefined),
  };
  const tokenTouchScanService = {
    middlewareHeight: jest.fn().mockResolvedValue(1500),
    scan: jest.fn().mockResolvedValue({
      complete: true,
      pages: 4,
      addresses: 30,
      marked: 2,
    }),
  };
  const tokenFiatRefreshService = {
    refreshAll: jest.fn().mockResolvedValue(null),
  };
  const service = new FastPullTokensService(
    tokensService as any,
    communityFactoryService as any,
    transactionService as any,
    syncStateRepository as any,
    holdersQueue as any,
    infoQueue as any,
    tokenRefreshState as any,
    tokenTouchScanService as any,
    tokenFiatRefreshService as any,
  );
  return {
    service,
    tokensService,
    communityFactoryService,
    transactionService,
    syncStateRepository,
    holdersQueue,
    infoQueue,
    tokenRefreshState,
    tokenTouchScanService,
    tokenFiatRefreshService,
  };
};

describe('FastPullTokensService.pullLatestCreatedTokens', () => {
  const createTx = {
    hash: 'th_create',
    micro_time: 1793759698409,
    tx: { function: 'create_community', caller_id: 'ak_creator' },
  };

  let deps: ReturnType<typeof build>;

  beforeEach(() => {
    (fetchJson as jest.Mock)
      .mockReset()
      .mockResolvedValue({ data: [createTx], next: null });
    deps = build();
  });

  it('indexes the last 100 blocks of factory calls without deleting tokens', async () => {
    await deps.service.pullLatestCreatedTokens();

    const url = new URL((fetchJson as jest.Mock).mock.calls[0][0]);
    expect(url.href.startsWith(ACTIVE_NETWORK.middlewareUrl)).toBe(true);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      direction: 'backward',
      limit: '100',
      scope: 'gen:900-1000',
      type: 'contract_call',
      contract: FACTORY,
    });
    expect(
      deps.tokensService.createTokenFromRawTransaction,
    ).toHaveBeenCalledWith(createTx);
    expect(deps.transactionService.saveTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ hash: 'th_create', microTime: 1793759698409 }),
      { sale_address: 'ct_sale' },
    );
  });

  it('does nothing before the indexer has a tip', async () => {
    deps.syncStateRepository.findOne.mockResolvedValue(null);

    await deps.service.pullLatestCreatedTokens();

    expect(fetchJson).not.toHaveBeenCalled();
  });

  it('runs again after a failed run', async () => {
    deps.communityFactoryService.getCurrentFactory.mockRejectedValueOnce(
      new Error('node down'),
    );

    await expect(deps.service.pullLatestCreatedTokens()).rejects.toThrow(
      'node down',
    );
    await deps.service.pullLatestCreatedTokens();

    expect(fetchJson).toHaveBeenCalledTimes(1);
  });
});

describe('FastPullTokensService.fastPullTokens', () => {
  const createTx = (sale: string) => ({
    hash: `th_${sale}`,
    micro_time: 1793759698409,
    tx: {
      function: 'create_community',
      return: { value: [{}, { value: sale }] },
    },
  });
  const ORIGINAL_MODE = process.env.TOKEN_DAILY_REFRESH_MODE;

  let deps: ReturnType<typeof build>;
  let errorLog: jest.SpyInstance;
  let warnLog: jest.SpyInstance;

  // ct_new is a new row, ct_changed a rewritten one, ct_same untouched.
  const stored = {
    ct_new: { written: true, isNewToken: true },
    ct_changed: { written: true, isNewToken: false },
    ct_same: { written: false, isNewToken: false },
  };

  beforeEach(() => {
    (fetchJson as jest.Mock).mockReset().mockResolvedValue({
      data: Object.keys(stored).map(createTx),
      next: null,
    });
    deps = build();
    deps.tokensService.storeCreateTransaction.mockImplementation(
      async (transaction) => {
        const sale = transaction.tx.return.value[1].value;
        return { token: { sale_address: sale }, ...stored[sale] };
      },
    );
    errorLog = jest
      .spyOn((deps.service as any).logger, 'error')
      .mockImplementation(() => undefined);
    warnLog = jest
      .spyOn((deps.service as any).logger, 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    if (ORIGINAL_MODE === undefined) {
      delete process.env.TOKEN_DAILY_REFRESH_MODE;
    } else {
      process.env.TOKEN_DAILY_REFRESH_MODE = ORIGINAL_MODE;
    }
  });

  const run = async (mode?: string) => {
    if (mode === undefined) delete process.env.TOKEN_DAILY_REFRESH_MODE;
    else process.env.TOKEN_DAILY_REFRESH_MODE = mode;
    await deps.service.fastPullTokens();
  };

  const queuedSales = () =>
    deps.infoQueue.addBulk.mock.calls.flatMap(([jobs]) =>
      jobs.map((job) => job.data.saleAddress),
    );

  // Delayed and failed jobs go with their data first: empty() alone would
  // keep their job ids taken.
  const expectQueuesEmptiedBeforeReplay = () => {
    const replayStart = (fetchJson as jest.Mock).mock.invocationCallOrder[0];
    for (const { clean, empty } of [deps.holdersQueue, deps.infoQueue]) {
      expect(clean.mock.calls).toEqual([
        [0, 'delayed'],
        [0, 'failed'],
      ]);
      expect(clean.mock.invocationCallOrder[0]).toBeLessThan(
        empty.mock.invocationCallOrder[0],
      );
      for (const order of clean.mock.invocationCallOrder) {
        expect(order).toBeLessThan(replayStart);
      }
      expect(empty.mock.invocationCallOrder[0]).toBeLessThan(replayStart);
    }
  };

  // A factory call that creates nothing, like most of the replayed history.
  const withNonCreateCall = () => {
    (fetchJson as jest.Mock).mockResolvedValue({
      data: [
        ...Object.keys(stored).map(createTx),
        {
          hash: 'th_other',
          tx: {
            function: 'add_collection',
            return: { value: [{}, { value: 'ct_other' }] },
          },
        },
      ],
      next: null,
    });
    deps.tokensService.storeCreateTransaction.mockImplementation(
      async (transaction) => {
        if (transaction.tx.function !== 'create_community') return null;
        const sale = transaction.tx.return.value[1].value;
        return { token: { sale_address: sale }, ...stored[sale] };
      },
    );
  };

  describe('full mode (the default)', () => {
    it('empties the queues and re-reads every token the factory created', async () => {
      await run();

      expect(deps.holdersQueue.empty).toHaveBeenCalled();
      expect(deps.infoQueue.empty).toHaveBeenCalled();
      expect(
        deps.tokensService.createTokenFromRawTransaction,
      ).toHaveBeenCalledTimes(3);
      expect(deps.transactionService.saveTransaction).toHaveBeenCalledTimes(3);
      expect(deps.tokenTouchScanService.scan).not.toHaveBeenCalled();
      expect(deps.tokenFiatRefreshService.refreshAll).not.toHaveBeenCalled();
      expect(deps.infoQueue.addBulk).not.toHaveBeenCalled();
      // None of the other modes' state is read or written.
      expect(
        deps.tokenTouchScanService.middlewareHeight,
      ).not.toHaveBeenCalled();
      for (const method of [
        'markAll',
        'markSlice',
        'setScannedHeight',
        'countMarks',
        'markedSaleAddresses',
        'takeShadowHits',
      ] as const) {
        expect(deps.tokenRefreshState[method]).not.toHaveBeenCalled();
      }
      expect(deps.tokensService.storeCreateTransaction).not.toHaveBeenCalled();
    });

    it('empties the queues before the replay queues its jobs', async () => {
      await run('full');

      expectQueuesEmptiedBeforeReplay();
    });

    it('drops the scan checkpoint, so a later switch starts with a full refresh', async () => {
      await run('full');

      expect(deps.tokenRefreshState.clearScannedHeight).toHaveBeenCalled();
    });

    it('still re-reads every token when the checkpoint cannot be dropped', async () => {
      deps.tokenRefreshState.clearScannedHeight.mockRejectedValue(
        new Error('db down'),
      );

      await run('full');

      expect(
        deps.tokensService.createTokenFromRawTransaction,
      ).toHaveBeenCalledTimes(3);
    });

    // Only shadow runs check them, so a later shadow run would report them
    // as misses.
    it('drops earlier shadow hits', async () => {
      await run('full');

      expect(deps.tokenRefreshState.clearShadowHits).toHaveBeenCalledTimes(1);
    });

    it('still empties the queues and re-reads every token when the shadow hits cannot be dropped', async () => {
      deps.tokenRefreshState.clearShadowHits.mockRejectedValue(
        new Error('db down'),
      );

      await run('full');

      expect(errorLog).toHaveBeenCalledWith(
        'FastPullTokensService: failed to clear the shadow hits',
        expect.stringContaining('db down'),
      );
      expectQueuesEmptiedBeforeReplay();
      expect(
        deps.tokensService.createTokenFromRawTransaction,
      ).toHaveBeenCalledTimes(3);
    });
  });

  describe('shadow mode', () => {
    it('scans from the checkpoint, then re-reads every token with the comparison on', async () => {
      await run('shadow');

      // 100 generations of overlap below the checkpoint.
      expect(deps.tokenTouchScanService.scan).toHaveBeenCalledWith(900, 1500);
      expect(deps.tokenRefreshState.setScannedHeight).toHaveBeenCalledWith(
        1500,
      );
      expect(
        deps.tokenTouchScanService.scan.mock.invocationCallOrder[0],
      ).toBeLessThan(deps.infoQueue.empty.mock.invocationCallOrder[0]);
      expect(deps.holdersQueue.empty).toHaveBeenCalled();
      // Rows the replay rewrote are re-read in changed mode anyway.
      expect(deps.tokensService.queueTokenInfoPull.mock.calls).toEqual([
        ['ct_new', { lifo: true, shadowCompare: false }],
        ['ct_changed', { lifo: false, shadowCompare: false }],
        ['ct_same', { lifo: false, shadowCompare: true }],
      ]);
      expect(deps.transactionService.saveTransaction).toHaveBeenCalledTimes(3);
      expect(warnLog).toHaveBeenCalledWith(
        'TokenRefreshShadow: daily run: scan gen:900-1500 complete=true pages=4 addresses=30 marked=2, hits: 0 explained, 0 missed, replay rewrote 2 tokens, comparing=true',
      );
      expect(errorLog).not.toHaveBeenCalled();
      // None of changed mode's work, and the hits wait for their check.
      expect(deps.tokenFiatRefreshService.refreshAll).not.toHaveBeenCalled();
      expect(deps.tokenRefreshState.markAll).not.toHaveBeenCalled();
      expect(deps.tokenRefreshState.markSlice).not.toHaveBeenCalled();
      expect(deps.infoQueue.addBulk).not.toHaveBeenCalled();
      expect(deps.tokenRefreshState.clearShadowHits).not.toHaveBeenCalled();
    });

    it('empties the queues before the replay queues its jobs', async () => {
      await run('shadow');

      expectQueuesEmptiedBeforeReplay();
    });

    it('skips factory calls that create no token', async () => {
      withNonCreateCall();

      await run('shadow');

      expect(deps.tokensService.storeCreateTransaction).toHaveBeenCalledTimes(
        4,
      );
      expect(deps.transactionService.saveTransaction).toHaveBeenCalledTimes(3);
      expect(
        deps.tokensService.queueTokenInfoPull.mock.calls.map(([sale]) => sale),
      ).toEqual(['ct_new', 'ct_changed', 'ct_same']);
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('marks the rows the replay wrote, as changed mode re-reads them', async () => {
      await run('shadow');

      expect(deps.tokenRefreshState.mark.mock.calls).toEqual([
        [['ct_new']],
        [['ct_changed']],
      ]);
      // Marked before its job is queued, so the job sees the mark.
      expect(
        deps.tokenRefreshState.mark.mock.invocationCallOrder[0],
      ).toBeLessThan(
        deps.tokensService.queueTokenInfoPull.mock.invocationCallOrder[0],
      );
    });

    it('still queues a rewritten row when its mark fails, without comparing it', async () => {
      deps.tokenRefreshState.mark.mockRejectedValue(new Error('db down'));

      await run('shadow');

      expect(deps.tokensService.queueTokenInfoPull.mock.calls).toEqual([
        ['ct_new', { lifo: true, shadowCompare: false }],
        ['ct_changed', { lifo: false, shadowCompare: false }],
        ['ct_same', { lifo: false, shadowCompare: true }],
      ]);
    });

    it('compares nothing after an incomplete scan, and keeps the checkpoint', async () => {
      deps.tokenTouchScanService.scan.mockResolvedValue({
        complete: false,
        pages: 1,
        addresses: 3,
        marked: 1,
      });

      await run('shadow');

      expect(deps.tokenRefreshState.setScannedHeight).not.toHaveBeenCalled();
      expect(deps.tokensService.queueTokenInfoPull).toHaveBeenCalledWith(
        'ct_same',
        { lifo: false, shadowCompare: false },
      );
      // The hits wait for the next complete scan, whose window covers them.
      expect(deps.tokenRefreshState.takeShadowHits).not.toHaveBeenCalled();
      expect(warnLog).toHaveBeenCalledWith(
        expect.stringContaining('marked=1, hits not checked, replay'),
      );
    });

    it('only sets a checkpoint on its first run', async () => {
      deps.tokenRefreshState.scannedHeight.mockResolvedValue(null);

      await run('shadow');

      expect(deps.tokenTouchScanService.scan).not.toHaveBeenCalled();
      expect(deps.tokenRefreshState.setScannedHeight).toHaveBeenCalledWith(
        1500,
      );
      expect(deps.tokensService.queueTokenInfoPull).toHaveBeenCalledWith(
        'ct_same',
        { lifo: false, shadowCompare: false },
      );
      expect(deps.tokenRefreshState.takeShadowHits).not.toHaveBeenCalled();
      expect(warnLog).toHaveBeenCalledWith(
        expect.stringContaining(
          'no scan, hits not checked, replay rewrote 2 tokens, comparing=false',
        ),
      );
    });

    it('still re-reads every token when the scan fails', async () => {
      deps.tokenTouchScanService.middlewareHeight.mockRejectedValue(
        new Error('mdw down'),
      );

      await run('shadow');

      expect(deps.tokensService.queueTokenInfoPull).toHaveBeenCalledTimes(3);
      expect(deps.tokensService.queueTokenInfoPull).toHaveBeenCalledWith(
        'ct_same',
        { lifo: false, shadowCompare: false },
      );
    });

    it('scans nothing when the middleware is behind the checkpoint', async () => {
      deps.tokenTouchScanService.middlewareHeight.mockResolvedValue(990);

      await run('shadow');

      expect(deps.tokenTouchScanService.scan).not.toHaveBeenCalled();
      expect(deps.tokenRefreshState.setScannedHeight).not.toHaveBeenCalled();
      expect(deps.tokensService.queueTokenInfoPull).toHaveBeenCalledWith(
        'ct_same',
        { lifo: false, shadowCompare: false },
      );
    });

    describe('earlier hits', () => {
      const hit = (sale: string, explained: boolean) => ({
        sale_address: sale,
        explained,
      });

      // A hit recorded after the scan read its tip may come from a tx the
      // scan did not cover, and today's jobs clear the marks that explain
      // hits.
      it('are taken after the scan and before the queues are emptied, up to the run start', async () => {
        const runStart = new Date('2026-12-11T10:00:00Z');
        jest.useFakeTimers({
          now: runStart,
          doNotFake: [
            'nextTick',
            'queueMicrotask',
            'setImmediate',
            'clearImmediate',
            'setTimeout',
            'clearTimeout',
            'setInterval',
            'clearInterval',
          ],
        });
        try {
          deps.tokenTouchScanService.scan.mockImplementation(async () => {
            jest.setSystemTime(new Date('2026-12-11T10:05:00Z'));
            return { complete: true, pages: 4, addresses: 30, marked: 2 };
          });

          await run('shadow');
        } finally {
          jest.useRealTimers();
        }

        expect(deps.tokenRefreshState.takeShadowHits.mock.calls).toEqual([
          [runStart],
        ]);
        const taken =
          deps.tokenRefreshState.takeShadowHits.mock.invocationCallOrder[0];
        expect(
          deps.tokenTouchScanService.scan.mock.invocationCallOrder[0],
        ).toBeLessThan(taken);
        for (const queue of [deps.holdersQueue, deps.infoQueue]) {
          expect(taken).toBeLessThan(queue.clean.mock.invocationCallOrder[0]);
        }
      });

      it('logs at error the ones still unmarked, and counts both kinds', async () => {
        deps.tokenRefreshState.takeShadowHits.mockResolvedValue([
          hit('ct_a', true),
          hit('ct_b', false),
          hit('ct_c', false),
        ]);

        await run('shadow');

        expect(errorLog.mock.calls).toEqual([
          [
            'TokenRefreshShadow: 2 changed tokens still unmarked after the next scan: ct_b, ct_c',
          ],
        ]);
        expect(warnLog).toHaveBeenCalledWith(
          expect.stringContaining(
            'marked=2, hits: 1 explained, 2 missed, replay rewrote 2 tokens',
          ),
        );
      });

      it('log nothing at error when every one is explained', async () => {
        deps.tokenRefreshState.takeShadowHits.mockResolvedValue([
          hit('ct_a', true),
        ]);

        await run('shadow');

        expect(errorLog).not.toHaveBeenCalled();
        expect(warnLog).toHaveBeenCalledWith(
          expect.stringContaining('hits: 1 explained, 0 missed'),
        );
      });

      it('list at most 50 misses', async () => {
        const misses = Array.from({ length: 51 }, (_, i) => `ct_${i}`);
        deps.tokenRefreshState.takeShadowHits.mockResolvedValue(
          misses.map((sale) => hit(sale, false)),
        );

        await run('shadow');

        expect(errorLog.mock.calls).toEqual([
          [
            `TokenRefreshShadow: 51 changed tokens still unmarked after the next scan: ${misses.slice(0, 50).join(', ')}, ...`,
          ],
        ]);
      });

      it('that cannot be taken leave the run and its comparison going', async () => {
        deps.tokenRefreshState.takeShadowHits.mockRejectedValue(
          new Error('db down'),
        );

        await run('shadow');

        expect(errorLog).toHaveBeenCalledWith(
          'FastPullTokensService: failed to check the shadow hits',
          expect.stringContaining('db down'),
        );
        expect(deps.tokensService.queueTokenInfoPull).toHaveBeenCalledWith(
          'ct_same',
          { lifo: false, shadowCompare: true },
        );
        expect(warnLog).toHaveBeenCalledWith(
          expect.stringContaining(
            'marked=2, hits not checked, replay rewrote 2 tokens, comparing=true',
          ),
        );
      });
    });
  });

  describe('changed mode', () => {
    // Day 20798 since the epoch, so rotation slice 8 of 30.
    const TODAY = Date.parse('2026-12-11T10:00:00Z');
    let now: jest.SpyInstance;

    beforeEach(() => {
      now = jest.spyOn(Date, 'now').mockReturnValue(TODAY);
      deps.tokenRefreshState.markedSaleAddresses.mockResolvedValue([
        'ct_touched',
        'ct_new',
        'ct_changed',
      ]);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('re-reads only marked tokens, without emptying the queues', async () => {
      await run('changed');

      expect(deps.tokenTouchScanService.scan).toHaveBeenCalledWith(900, 1500);
      expect(deps.tokenRefreshState.setScannedHeight.mock.calls).toEqual([
        [1500],
      ]);
      expect(deps.tokenRefreshState.markAll).not.toHaveBeenCalled();
      for (const queue of [deps.holdersQueue, deps.infoQueue]) {
        expect(queue.clean).not.toHaveBeenCalled();
        expect(queue.empty).not.toHaveBeenCalled();
      }
      expect(deps.tokenRefreshState.mark.mock.calls).toEqual([
        [['ct_new']],
        [['ct_changed']],
      ]);
      expect(deps.tokensService.queueTokenInfoPull).not.toHaveBeenCalled();
      expect(deps.tokenRefreshState.takeShadowHits).not.toHaveBeenCalled();
      expect(
        deps.tokensService.createTokenFromRawTransaction,
      ).not.toHaveBeenCalled();
      expect(deps.transactionService.saveTransaction).toHaveBeenCalledTimes(3);
      expect(deps.infoQueue.addBulk).toHaveBeenCalledWith([
        {
          data: { saleAddress: 'ct_touched' },
          opts: {
            jobId: 'pullTokenInfo-ct_touched',
            removeOnComplete: true,
            removeOnFail: true,
          },
        },
        {
          data: { saleAddress: 'ct_new' },
          opts: {
            jobId: 'pullTokenInfo-ct_new',
            removeOnComplete: true,
            removeOnFail: true,
          },
        },
        {
          data: { saleAddress: 'ct_changed' },
          opts: {
            jobId: 'pullTokenInfo-ct_changed',
            removeOnComplete: true,
            removeOnFail: true,
          },
        },
      ]);
      // Queued after the replay, so its marks are included.
      expect(
        deps.tokenRefreshState.markedSaleAddresses.mock.invocationCallOrder[0],
      ).toBeGreaterThan(
        deps.tokenRefreshState.mark.mock.invocationCallOrder[1],
      );
    });

    it('logs one summary, counting the marks left from earlier runs', async () => {
      await run('changed');

      expect(warnLog.mock.calls).toEqual([
        [
          'TokenRefreshChanged: daily run: scan gen:900-1500 complete=true pages=4 addresses=30 marked=2, replay rewrote 2 tokens, rotation slice 8/30 marked 5, queued 3 (4 marked before this run)',
        ],
      ]);
      expect(errorLog).not.toHaveBeenCalled();
      // Counted before the scan and the replay add today's marks.
      const counted =
        deps.tokenRefreshState.countMarks.mock.invocationCallOrder[0];
      expect(counted).toBeLessThan(
        deps.tokenTouchScanService.scan.mock.invocationCallOrder[0],
      );
      expect(counted).toBeLessThan(
        deps.tokenRefreshState.mark.mock.invocationCallOrder[0],
      );
    });

    it('still queues marked tokens when the marks cannot be counted', async () => {
      deps.tokenRefreshState.countMarks.mockRejectedValue(new Error('db down'));

      await run('changed');

      expect(queuedSales()).toEqual(['ct_touched', 'ct_new', 'ct_changed']);
      expect(warnLog).toHaveBeenCalledWith(
        expect.stringContaining('queued 3 (unknown marked before this run)'),
      );
    });

    it('refreshes fiat for every token', async () => {
      await run('changed');

      expect(deps.tokenFiatRefreshService.refreshAll).toHaveBeenCalledTimes(1);
    });

    // Every token is re-read within 30 days, even one nothing marks.
    it('marks one rotation slice a day before queueing, and the next one the next day', async () => {
      await run('changed');
      now.mockReturnValue(TODAY + 86_400_000);
      await run('changed');

      expect(deps.tokenRefreshState.markSlice.mock.calls).toEqual([
        [8, 30],
        [9, 30],
      ]);
      expect(
        deps.tokenRefreshState.markSlice.mock.invocationCallOrder[0],
      ).toBeLessThan(
        deps.tokenRefreshState.markedSaleAddresses.mock.invocationCallOrder[0],
      );
    });

    it('still queues marked tokens when the rotation slice cannot be marked', async () => {
      deps.tokenRefreshState.markSlice.mockRejectedValue(new Error('db down'));

      await run('changed');

      expect(queuedSales()).toEqual(['ct_touched', 'ct_new', 'ct_changed']);
      expect(errorLog).toHaveBeenCalledWith(
        'FastPullTokensService: failed to mark rotation slice 8/30',
        expect.stringContaining('db down'),
      );
      expect(warnLog).toHaveBeenCalledWith(
        expect.stringContaining('rotation failed, queued 3'),
      );
    });

    // The fiat pass runs for an hour; the re-reads must not wait for it.
    it('queues marked tokens while the fiat refresh is still running', async () => {
      deps.tokenFiatRefreshService.refreshAll.mockReturnValue(
        new Promise(() => undefined),
      );

      await run('changed');

      expect(queuedSales()).toEqual(['ct_touched', 'ct_new', 'ct_changed']);
    });

    it('drops earlier shadow hits', async () => {
      await run('changed');

      expect(deps.tokenRefreshState.clearShadowHits).toHaveBeenCalledTimes(1);
      expect(deps.tokenRefreshState.takeShadowHits).not.toHaveBeenCalled();
    });

    it('still scans and queues marked tokens when the shadow hits cannot be dropped', async () => {
      deps.tokenRefreshState.clearShadowHits.mockRejectedValue(
        new Error('db down'),
      );

      await run('changed');

      expect(errorLog).toHaveBeenCalledWith(
        'FastPullTokensService: failed to clear the shadow hits',
        expect.stringContaining('db down'),
      );
      expect(deps.tokenTouchScanService.scan).toHaveBeenCalledWith(900, 1500);
      expect(queuedSales()).toEqual(['ct_touched', 'ct_new', 'ct_changed']);
    });

    it('only logs a failed fiat refresh', async () => {
      deps.tokenFiatRefreshService.refreshAll.mockRejectedValue(
        new Error('db down'),
      );

      await run('changed');
      await new Promise(setImmediate);

      expect(queuedSales()).toEqual(['ct_touched', 'ct_new', 'ct_changed']);
      expect(errorLog).toHaveBeenCalledWith(
        'FastPullTokensService: fiat refresh failed',
        expect.stringContaining('db down'),
      );
    });

    it('skips factory calls that create no token', async () => {
      withNonCreateCall();

      await run('changed');

      expect(deps.tokensService.storeCreateTransaction).toHaveBeenCalledTimes(
        4,
      );
      expect(deps.transactionService.saveTransaction).toHaveBeenCalledTimes(3);
      expect(deps.tokenRefreshState.mark.mock.calls).toEqual([
        [['ct_new']],
        [['ct_changed']],
      ]);
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('queues in batches', async () => {
      const sales = Array.from({ length: 2_500 }, (_, i) => `ct_${i}`);
      deps.tokenRefreshState.markedSaleAddresses.mockResolvedValue(sales);

      await run('changed');

      expect(
        deps.infoQueue.addBulk.mock.calls.map(([jobs]) => jobs.length),
      ).toEqual([1_000, 1_000, 500]);
      expect(queuedSales()).toEqual(sales);
    });

    it('re-reads every token once when there is no checkpoint', async () => {
      deps.tokenRefreshState.scannedHeight.mockResolvedValue(null);

      await run('changed');

      expect(deps.tokenTouchScanService.scan).not.toHaveBeenCalled();
      expect(deps.tokenRefreshState.markAll).toHaveBeenCalled();
      expect(deps.tokenRefreshState.setScannedHeight).toHaveBeenCalledWith(
        1500,
      );
      expect(deps.infoQueue.addBulk).toHaveBeenCalled();
      expect(warnLog).toHaveBeenCalledWith(
        expect.stringContaining('daily run: no checkpoint, marked all 3,'),
      );
    });

    it('sets no checkpoint without a middleware height, so the full refresh repeats', async () => {
      deps.tokenRefreshState.scannedHeight.mockResolvedValue(null);
      deps.tokenTouchScanService.middlewareHeight.mockRejectedValue(
        new Error('mdw down'),
      );

      await run('changed');

      expect(deps.tokenRefreshState.markAll).toHaveBeenCalled();
      expect(deps.tokenRefreshState.setScannedHeight).not.toHaveBeenCalled();
      expect(deps.infoQueue.addBulk).toHaveBeenCalled();
    });

    // The tip read for the fallback, which must come before markAll.
    const expectMarkedAllFromTip = (tipCall: number) => {
      expect(deps.tokenRefreshState.markAll).toHaveBeenCalledTimes(1);
      expect(
        deps.tokenTouchScanService.middlewareHeight.mock.invocationCallOrder[
          tipCall
        ],
      ).toBeLessThan(
        deps.tokenRefreshState.markAll.mock.invocationCallOrder[0],
      );
    };

    it('re-reads every token after an incomplete scan, and restarts the checkpoint at the tip', async () => {
      deps.tokenTouchScanService.scan.mockResolvedValue({
        complete: false,
        pages: 1,
        addresses: 3,
        marked: 1,
      });
      deps.tokenTouchScanService.middlewareHeight
        .mockResolvedValueOnce(1500)
        .mockResolvedValueOnce(1510);

      await run('changed');

      expectMarkedAllFromTip(1);
      expect(deps.tokenRefreshState.setScannedHeight.mock.calls).toEqual([
        [1510],
      ]);
      expect(queuedSales()).toEqual(['ct_touched', 'ct_new', 'ct_changed']);
      expect(warnLog).toHaveBeenCalledWith(
        expect.stringContaining(
          'daily run: scan gen:900-1500 complete=false pages=1 addresses=3 marked=1, marked all 3, replay',
        ),
      );
    });

    it('re-reads every token when the scan fails', async () => {
      deps.tokenTouchScanService.scan.mockRejectedValue(new Error('db down'));

      await run('changed');

      expectMarkedAllFromTip(1);
      expect(deps.tokenRefreshState.setScannedHeight).toHaveBeenCalledWith(
        1500,
      );
      expect(queuedSales()).toEqual(['ct_touched', 'ct_new', 'ct_changed']);
      expect(warnLog).toHaveBeenCalledWith(
        expect.stringContaining('daily run: scan failed, marked all 3,'),
      );
    });

    it('re-reads every token when the checkpoint cannot be read', async () => {
      deps.tokenRefreshState.scannedHeight.mockRejectedValue(
        new Error('db down'),
      );

      await run('changed');

      expect(deps.tokenTouchScanService.scan).not.toHaveBeenCalled();
      expectMarkedAllFromTip(0);
      expect(deps.tokenRefreshState.setScannedHeight).toHaveBeenCalledWith(
        1500,
      );
    });

    it('re-reads every token but keeps the checkpoint while the middleware is down', async () => {
      deps.tokenTouchScanService.middlewareHeight.mockRejectedValue(
        new Error('mdw down'),
      );

      await run('changed');

      expect(deps.tokenRefreshState.markAll).toHaveBeenCalledTimes(1);
      expect(deps.tokenRefreshState.setScannedHeight).not.toHaveBeenCalled();
      expect(queuedSales()).toEqual(['ct_touched', 'ct_new', 'ct_changed']);
    });

    it('scans, without re-reading every token, when the middleware tip is at the checkpoint', async () => {
      deps.tokenTouchScanService.middlewareHeight.mockResolvedValue(1000);

      await run('changed');

      expect(deps.tokenTouchScanService.scan).toHaveBeenCalledWith(900, 1000);
      expect(deps.tokenRefreshState.setScannedHeight.mock.calls).toEqual([
        [1000],
      ]);
      expect(deps.tokenRefreshState.markAll).not.toHaveBeenCalled();
      expect(warnLog).toHaveBeenCalledWith(
        expect.stringContaining(
          'daily run: scan gen:900-1000 complete=true pages=4 addresses=30 marked=2, replay',
        ),
      );
    });

    it('resets a checkpoint above the middleware tip', async () => {
      deps.tokenTouchScanService.middlewareHeight.mockResolvedValue(990);

      await run('changed');

      expect(deps.tokenTouchScanService.scan).not.toHaveBeenCalled();
      expectMarkedAllFromTip(1);
      expect(deps.tokenRefreshState.setScannedHeight.mock.calls).toEqual([
        [990],
      ]);
    });

    it('still queues earlier marks when marking every token fails', async () => {
      deps.tokenRefreshState.scannedHeight.mockResolvedValue(null);
      deps.tokenRefreshState.markAll.mockRejectedValue(new Error('db down'));

      await run('changed');

      // Without the marks, the checkpoint would skip their re-read.
      expect(deps.tokenRefreshState.setScannedHeight).not.toHaveBeenCalled();
      expect(queuedSales()).toEqual(['ct_touched', 'ct_new', 'ct_changed']);
      expect(warnLog).toHaveBeenCalledWith(
        expect.stringContaining(
          'daily run: no checkpoint, marking all failed, replay',
        ),
      );
    });

    it('queues a rewritten row itself when its mark fails', async () => {
      deps.tokenRefreshState.mark.mockRejectedValue(new Error('db down'));

      await run('changed');

      expect(deps.tokensService.queueTokenInfoPull.mock.calls).toEqual([
        ['ct_new', { lifo: true }],
        ['ct_changed', { lifo: false }],
      ]);
      expect(queuedSales()).toEqual(['ct_touched', 'ct_new', 'ct_changed']);
    });
  });

  it('runs one daily refresh at a time', async () => {
    let release: () => void = () => undefined;
    deps.tokenRefreshState.clearScannedHeight.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );

    const first = run('full');
    await deps.service.fastPullTokens();
    release();
    await first;

    expect(deps.holdersQueue.empty).toHaveBeenCalledTimes(1);
  });

  it('logs a failed run, and runs again the next time', async () => {
    deps.holdersQueue.clean.mockRejectedValueOnce(new Error('redis down'));

    await expect(run('full')).resolves.toBeUndefined();

    expect(errorLog).toHaveBeenCalledWith(
      'FastPullTokensService->fastPullTokens: redis down',
      expect.any(String),
    );
    expect(
      deps.tokensService.createTokenFromRawTransaction,
    ).not.toHaveBeenCalled();

    await run('full');

    expect(
      deps.tokensService.createTokenFromRawTransaction,
    ).toHaveBeenCalledTimes(3);
  });

  it('logs a failed-job cleanup that fails, and still re-reads every token', async () => {
    deps.infoQueue.clean.mockImplementation(async (_grace, status) => {
      if (status === 'failed') throw new Error('redis down');
      return [];
    });

    await run('full');

    expect(warnLog).toHaveBeenCalledWith(
      'FastPullTokensService: failed to clean the failed jobs of pull-token-price: redis down',
    );
    expect(errorLog).not.toHaveBeenCalled();
    expect(deps.infoQueue.empty).toHaveBeenCalled();
    expect(
      deps.tokensService.createTokenFromRawTransaction,
    ).toHaveBeenCalledTimes(3);
  });
});
