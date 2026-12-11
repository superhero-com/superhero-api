import { BclPlugin } from './bcl.plugin';

describe('BclPlugin.onReorg', () => {
  const setup = () => {
    const deleteQuery = {
      delete: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ raw: [], affected: 0 }),
    };
    const transactionRepository = {
      createQueryBuilder: jest.fn(() => deleteQuery),
      query: jest.fn().mockResolvedValue([]),
      manager: { query: jest.fn().mockResolvedValue([]) },
    };
    const accountService = {
      ensureAccountFromTransactions: jest.fn().mockResolvedValue(null),
    };
    const tokenRefreshState = { mark: jest.fn().mockResolvedValue(0) };
    const plugin = new BclPlugin(
      {} as any,
      {} as any,
      transactionRepository as any,
      {} as any,
      accountService as any,
      tokenRefreshState as any,
    );
    const logError = jest
      .spyOn((plugin as any).logger, 'error')
      .mockImplementation(() => undefined);
    jest.spyOn((plugin as any).logger, 'log').mockImplementation(() => {});

    return {
      plugin,
      deleteQuery,
      transactionRepository,
      accountService,
      tokenRefreshState,
      logError,
    };
  };

  it('does nothing for an empty hash list', async () => {
    const { plugin, transactionRepository, accountService } = setup();

    await plugin.onReorg([]);

    expect(transactionRepository.createQueryBuilder).not.toHaveBeenCalled();
    expect(accountService.ensureAccountFromTransactions).not.toHaveBeenCalled();
  });

  it('deletes the trades of the removed txs and refreshes each trader once', async () => {
    const { plugin, deleteQuery, accountService } = setup();
    deleteQuery.execute.mockResolvedValue({
      raw: [{ address: 'ak_a' }, { address: 'ak_b' }, { address: 'ak_a' }],
      affected: 3,
    });

    await plugin.onReorg(['th_1', 'th_2', 'th_3']);

    expect(deleteQuery.where).toHaveBeenCalledWith('tx_hash IN (:...hashes)', {
      hashes: ['th_1', 'th_2', 'th_3'],
    });
    expect(
      accountService.ensureAccountFromTransactions.mock.calls.map(([a]) => a),
    ).toEqual(['ak_a', 'ak_b']);
  });

  it('refreshes no account when none of the txs had a trade', async () => {
    const { plugin, accountService } = setup();

    await plugin.onReorg(['th_not_bcl']);

    expect(accountService.ensureAccountFromTransactions).not.toHaveBeenCalled();
  });

  it('logs a failed delete and refreshes nothing', async () => {
    const { plugin, deleteQuery, accountService, logError } = setup();
    deleteQuery.execute.mockRejectedValue(new Error('pool timeout'));

    await expect(plugin.onReorg(['th_1'])).resolves.toBeUndefined();

    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('Failed to clean up removed transactions th_1'),
      expect.any(Error),
    );
    expect(accountService.ensureAccountFromTransactions).not.toHaveBeenCalled();
  });

  it('keeps refreshing the other traders when one refresh fails', async () => {
    const { plugin, deleteQuery, accountService, logError } = setup();
    deleteQuery.execute.mockResolvedValue({
      raw: [{ address: 'ak_a' }, { address: 'ak_b' }],
      affected: 2,
    });
    accountService.ensureAccountFromTransactions.mockRejectedValueOnce(
      new Error('pool timeout'),
    );

    await expect(plugin.onReorg(['th_1', 'th_2'])).resolves.toBeUndefined();

    expect(accountService.ensureAccountFromTransactions).toHaveBeenCalledWith(
      'ak_b',
    );
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('ak_a'),
      expect.any(Error),
    );
  });

  it('marks the tokens of the removed rows for a re-read', async () => {
    const { plugin, deleteQuery, tokenRefreshState } = setup();
    deleteQuery.execute.mockResolvedValue({
      raw: [
        { address: 'ak_a', sale_address: 'ct_x', tx_type: 'buy' },
        { address: 'ak_b', sale_address: 'ct_x', tx_type: 'sell' },
        { address: 'ak_c', sale_address: 'ct_y', tx_type: 'create_community' },
        { address: 'ak_d', sale_address: null, tx_type: 'buy' },
      ],
      affected: 4,
    });

    await plugin.onReorg(['th_1', 'th_2', 'th_3', 'th_4']);

    expect(tokenRefreshState.mark.mock.calls).toEqual([[['ct_x', 'ct_y']]]);
  });

  it('still refreshes the token counters when the mark fails', async () => {
    const { plugin, deleteQuery, transactionRepository, tokenRefreshState } =
      setup();
    deleteQuery.execute.mockResolvedValue({
      raw: [{ address: 'ak_a', sale_address: 'ct_x', tx_type: 'buy' }],
      affected: 1,
    });
    tokenRefreshState.mark.mockRejectedValue(new Error('pool timeout'));

    await expect(plugin.onReorg(['th_1'])).resolves.toBeUndefined();

    expect(transactionRepository.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE token'),
      ['ct_x'],
    );
    expect(transactionRepository.manager.query).toHaveBeenCalledWith(
      expect.any(String),
      ['ct_x', 1],
    );
  });

  it('keeps refreshing the other tokens when one token fails', async () => {
    const { plugin, deleteQuery, transactionRepository, logError } = setup();
    deleteQuery.execute.mockResolvedValue({
      raw: [
        { address: 'ak_a', sale_address: 'ct_x', tx_type: 'buy' },
        { address: 'ak_a', sale_address: 'ct_y', tx_type: 'sell' },
      ],
      affected: 2,
    });
    transactionRepository.query.mockRejectedValueOnce(
      new Error('pool timeout'),
    );

    await expect(plugin.onReorg(['th_1', 'th_2'])).resolves.toBeUndefined();

    expect(transactionRepository.query).toHaveBeenLastCalledWith(
      expect.any(String),
      ['ct_y'],
    );
    expect(transactionRepository.manager.query).toHaveBeenCalledTimes(1);
    expect(transactionRepository.manager.query).toHaveBeenCalledWith(
      expect.any(String),
      ['ct_y', 1],
    );
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('ct_x'),
      expect.any(Error),
    );
  });
});
