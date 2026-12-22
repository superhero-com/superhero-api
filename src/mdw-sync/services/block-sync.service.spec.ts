import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BlockSyncService } from './block-sync.service';
import { fetchJson, InvalidMiddlewareNextUrlError } from '@/utils/common';

jest.mock('@/utils/common', () => {
  const actual = jest.requireActual('@/utils/common');
  return {
    ...actual,
    fetchJson: jest.fn(),
    sanitizeJsonForPostgres: jest.fn((value) => value),
  };
});

// Broken pages and failing writes; what a sync stores is covered against
// Postgres in block-sync.service.integration.spec.ts.
describe('BlockSyncService', () => {
  const buildMiddlewareTransaction = () => ({
    hash: 'th_test_1',
    block_height: 123,
    block_hash: 'mh_test_1',
    micro_index: 1,
    micro_time: 1700000000000,
    signatures: [],
    encoded_tx: 'tx_test_1',
    tx: {
      type: 'ContractCallTx',
      contract_id: 'ct_test_1',
      function: 'transfer',
      caller_id: 'ak_caller_1',
    },
  });

  const setup = () => {
    const txRepository = {
      save: jest.fn(),
      upsert: jest.fn().mockResolvedValue(undefined),
      find: jest.fn().mockResolvedValue([]),
    } as any;
    const blockRepository = {
      upsert: jest.fn().mockResolvedValue(undefined),
    } as any;
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'mdw.middlewareUrl') {
          return 'https://mdw.test';
        }
        if (key === 'mdw.pageLimit') {
          return 100;
        }
        return undefined;
      }),
    } as unknown as ConfigService;
    const pluginBatchProcessor = {
      processBatch: jest.fn(),
      // Default: treat every transaction as relevant so the existing
      // persistence tests keep exercising the save/upsert paths.
      filterRelevantTransactions: jest.fn((txs: any[]) => txs),
      isRelevantTransaction: jest.fn(() => true),
    } as any;

    const service = new BlockSyncService(
      txRepository,
      blockRepository,
      configService,
      pluginBatchProcessor,
    );

    return {
      service,
      txRepository,
      pluginBatchProcessor,
      blockRepository,
    };
  };

  beforeAll(() => Logger.overrideLogger(false));

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stops key-block pagination without failing when middleware returns an invalid next URL', async () => {
    const { service, blockRepository } = setup();
    const loggerWarn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    (fetchJson as jest.Mock).mockResolvedValueOnce({
      data: [
        {
          hash: 'kh_3',
          height: 3,
          prev_hash: 'kh_2',
          prev_key_hash: 'kh_2',
          state_hash: 'bs_3',
          beneficiary: 'ak_ben',
          miner: 'ak_miner',
          time: '1700000000200',
          transactions_count: 0,
          micro_blocks_count: 0,
          beneficiary_reward: '0',
          flags: '{}',
          info: '{}',
          target: '1',
          version: 1,
        },
      ],
      next: 'https://evil.test/v3/key-blocks',
    });

    await service.syncBlocks(3, 3);

    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(blockRepository.upsert).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith(
      'BlockSyncService.syncBlocks: stopping pagination after invalid next URL',
      expect.any(Error),
    );
  });

  it('rejects an invalid next URL while collecting hashes for block validation', async () => {
    const { service } = setup();
    (fetchJson as jest.Mock).mockResolvedValueOnce({
      data: [buildMiddlewareTransaction()],
      next: 'https://evil.test/v3/transactions?cursor=2',
    });

    await expect(
      service.syncTransactions(123, 124, true, false, true),
    ).rejects.toThrow(InvalidMiddlewareNextUrlError);
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });

  it('stops transaction pagination without failing on an invalid next URL when not collecting hashes', async () => {
    const { service } = setup();
    const loggerWarn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    (fetchJson as jest.Mock).mockResolvedValueOnce({
      data: [buildMiddlewareTransaction()],
      next: 'https://evil.test/v3/transactions?cursor=2',
    });

    await expect(
      service.syncTransactions(123, 124, true, true, false),
    ).resolves.toEqual(new Map());
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith(
      'BlockSyncService.processTransactionPage: stopping pagination after invalid next URL',
      expect.any(Error),
    );
  });

  it('accepts an empty window while collecting hashes for block validation', async () => {
    const { service } = setup();
    (fetchJson as jest.Mock).mockResolvedValueOnce({ data: [], next: null });

    await expect(
      service.syncTransactions(123, 124, true, false, true),
    ).resolves.toEqual(new Map());
  });

  it.each([
    ['a 204', null],
    ['a body without data', {}],
  ])(
    'rejects %s while collecting hashes for block validation',
    async (_label, body) => {
      const { service } = setup();
      (fetchJson as jest.Mock).mockResolvedValueOnce(body);

      await expect(
        service.syncTransactions(123, 124, true, false, true),
      ).rejects.toThrow('Middleware returned no transaction page');
    },
  );

  it('ends transaction pagination on a 204 when not collecting hashes', async () => {
    const { service } = setup();
    (fetchJson as jest.Mock).mockResolvedValueOnce(null);

    await expect(
      service.syncTransactions(123, 124, true, true, false),
    ).resolves.toEqual(new Map());
  });

  it('fails fast on pool timeouts instead of falling back to repository.save', async () => {
    const { service, txRepository, pluginBatchProcessor } = setup();
    const loggerError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    (fetchJson as jest.Mock).mockResolvedValueOnce({
      data: [buildMiddlewareTransaction()],
      next: null,
    });
    txRepository.upsert.mockRejectedValueOnce(
      new Error('timeout exceeded when trying to connect'),
    );

    await expect(
      service.syncTransactions(123, 123, true, true),
    ).rejects.toThrow('timeout exceeded when trying to connect');

    expect(txRepository.save).not.toHaveBeenCalled();
    expect(pluginBatchProcessor.processBatch).not.toHaveBeenCalled();
    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining(
        'Database connectivity/pool issue during transaction bulk upsert batch: timeout exceeded when trying to connect.',
      ),
      expect.any(String),
    );
    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining('"issueKind":"pool_timeout"'),
      expect.any(String),
    );
    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining('"dbPoolMax":40'),
      expect.any(String),
    );
  });

  it('still falls back to repository.save for non-connectivity bulk insert errors', async () => {
    const { service, txRepository, pluginBatchProcessor } = setup();

    (fetchJson as jest.Mock).mockResolvedValueOnce({
      data: [buildMiddlewareTransaction()],
      next: null,
    });
    txRepository.upsert.mockRejectedValueOnce(
      new Error('duplicate key value violates unique constraint'),
    );
    txRepository.save.mockResolvedValueOnce({
      hash: 'th_test_1',
      block_height: 123,
    });

    const result = await service.syncTransactions(123, 123, true, true);

    expect(txRepository.save).toHaveBeenCalledTimes(1);
    expect(pluginBatchProcessor.processBatch).toHaveBeenCalledWith(
      [{ hash: 'th_test_1', block_height: 123 }],
      'backward',
    );
    expect(result.get(123)).toEqual(['th_test_1']);
  });

  describe('with plugin dispatch off', () => {
    it('upserts a range and collects its hashes without dispatching', async () => {
      const { service, txRepository, pluginBatchProcessor } = setup();
      (fetchJson as jest.Mock)
        .mockResolvedValueOnce({ data: [], next: null })
        .mockResolvedValueOnce({
          data: [buildMiddlewareTransaction()],
          next: null,
        });

      await expect(
        service.syncBlockRange(123, 123, false, true, false),
      ).resolves.toEqual(new Map([[123, ['th_test_1']]]));

      expect(txRepository.upsert).toHaveBeenCalledWith(
        [expect.objectContaining({ hash: 'th_test_1' })],
        expect.objectContaining({ conflictPaths: ['hash'] }),
      );
      // No logs/data re-read either: only plugins need it.
      expect(txRepository.find).not.toHaveBeenCalled();
      expect(pluginBatchProcessor.processBatch).not.toHaveBeenCalled();
    });

    it.each([
      ['the save fallback', true],
      ['non-bulk mode', false],
    ])('saves without dispatching in %s', async (_label, useBulkMode) => {
      const { service, txRepository, pluginBatchProcessor } = setup();
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      (fetchJson as jest.Mock).mockResolvedValueOnce({
        data: [buildMiddlewareTransaction()],
        next: null,
      });
      txRepository.upsert.mockRejectedValueOnce(
        new Error('duplicate key value violates unique constraint'),
      );
      txRepository.save.mockResolvedValueOnce({
        hash: 'th_test_1',
        block_height: 123,
      });

      const result = await service.syncTransactions(
        123,
        123,
        useBulkMode,
        false,
        true,
        false,
      );

      expect(txRepository.save).toHaveBeenCalledTimes(1);
      expect(pluginBatchProcessor.processBatch).not.toHaveBeenCalled();
      expect(result.get(123)).toEqual(['th_test_1']);
    });
  });
});
