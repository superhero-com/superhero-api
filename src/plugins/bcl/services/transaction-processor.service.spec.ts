import { Logger } from '@nestjs/common';
import { BCL_FUNCTIONS } from '@/configs';
import { SyncDirectionEnum } from '../../plugin.interface';
import { TransactionProcessorService } from './transaction-processor.service';

/**
 * Failures and ordering only; what gets stored is covered against Postgres in
 * transaction-processor.service.integration.spec.ts.
 */
describe('TransactionProcessorService', () => {
  const token = { sale_address: 'ct_sale', factory_address: 'ct_factory' };
  const buy = { hash: 'th_buy', function: BCL_FUNCTIONS.buy } as any;
  const create = {
    hash: 'th_create',
    function: BCL_FUNCTIONS.create_community,
  } as any;

  let service: TransactionProcessorService;
  let validation: { validateTransaction: jest.Mock };
  let persistence: Record<
    | 'lockTransaction'
    | 'cleanupOldTransactions'
    | 'saveTransaction'
    | 'refreshAccountFromTransactions',
    jest.Mock
  >;
  let tokens: Record<
    | 'getToken'
    | 'findByAddress'
    | 'createTokenFromRawTransaction'
    | 'update'
    | 'refreshTokenPrice'
    | 'updateTokenTrendingScore'
    | 'markForRefresh',
    jest.Mock
  >;
  let emitBalanceChanged: jest.Mock;
  let openTransaction: jest.Mock;

  const run = (tx: any) =>
    service.processTransaction(tx, SyncDirectionEnum.Live);

  beforeAll(() => Logger.overrideLogger(false));

  // A live trade of a stored token that succeeds, unless a test breaks a step.
  beforeEach(() => {
    validation = {
      validateTransaction: jest
        .fn()
        .mockResolvedValue({ isValid: true, saleAddress: 'ct_sale' }),
    };
    persistence = {
      lockTransaction: jest.fn(),
      cleanupOldTransactions: jest.fn().mockResolvedValue([]),
      saveTransaction: jest.fn().mockResolvedValue({ id: 1 }),
      refreshAccountFromTransactions: jest.fn(),
    };
    tokens = {
      getToken: jest.fn().mockResolvedValue(token),
      findByAddress: jest.fn().mockResolvedValue(null),
      createTokenFromRawTransaction: jest.fn().mockResolvedValue(token),
      update: jest.fn().mockResolvedValue(token),
      refreshTokenPrice: jest.fn(),
      updateTokenTrendingScore: jest.fn(),
      markForRefresh: jest.fn(),
    };
    emitBalanceChanged = jest.fn();
    openTransaction = jest.fn((handler: any) => handler({}));

    service = new TransactionProcessorService(
      validation as any,
      {
        calculatePrices: () => ({}),
        prepareTransactionData: async () => ({ address: 'ak_trader' }),
      } as any,
      persistence as any,
      {
        decodeTxEvents: async (_token: unknown, tx: unknown) => tx,
        parseTransactionData: async () => ({ _should_revalidate: false }),
        isTokenSupportedCollection: async () => true,
      } as any,
      tokens as any,
      { updateTokenHolder: async () => emitBalanceChanged } as any,
      { manager: { transaction: openTransaction } } as any,
    );
  });

  it('skips a transaction that is not a valid BCL call', async () => {
    validation.validateTransaction.mockResolvedValue({
      isValid: false,
      saleAddress: null,
    });

    expect(await run(buy)).toBeNull();
    expect(openTransaction).not.toHaveBeenCalled();
  });

  // Resolving a token can take node calls with retries, which would hold the
  // transaction's connection idle.
  describe('before a transaction is opened', () => {
    it('the token is resolved', async () => {
      tokens.getToken.mockImplementation(async () => {
        expect(openTransaction).not.toHaveBeenCalled();
        return token;
      });

      await run(buy);

      expect(openTransaction).toHaveBeenCalledTimes(1);
    });

    it('a trade of an unavailable token is skipped', async () => {
      tokens.getToken.mockResolvedValue(null);

      expect(await run(buy)).toBeNull();
      expect(openTransaction).not.toHaveBeenCalled();
    });

    it('a trade whose token lookup fails is rejected, so it is retried', async () => {
      tokens.getToken.mockRejectedValue(new Error('timeout exceeded'));

      await expect(run(buy)).rejects.toThrow('timeout exceeded');
      expect(openTransaction).not.toHaveBeenCalled();
    });
  });

  describe('a creation', () => {
    it('is built from its own call when the token lookup fails', async () => {
      tokens.getToken.mockRejectedValue(new Error('not deployed yet'));

      expect(await run(create)).toMatchObject({ transactionToken: token });
      expect(tokens.createTokenFromRawTransaction).toHaveBeenCalled();
    });

    it('is skipped when its call does not describe a token', async () => {
      tokens.getToken.mockResolvedValue(null);
      tokens.createTokenFromRawTransaction.mockResolvedValue(null);

      expect(await run(create)).toBeNull();
      expect(persistence.saveTransaction).not.toHaveBeenCalled();
      expect(tokens.markForRefresh).not.toHaveBeenCalled();
    });

    it('does not mark its token when the transaction rolls back', async () => {
      tokens.getToken.mockResolvedValue(null);
      persistence.saveTransaction.mockRejectedValue(new Error('save failed'));

      await expect(run(create)).rejects.toThrow('save failed');
      expect(tokens.markForRefresh).not.toHaveBeenCalled();
    });

    it('writes nothing without the transaction lock', async () => {
      tokens.getToken.mockResolvedValue(null);
      persistence.lockTransaction.mockRejectedValue(new Error('lock failed'));

      await expect(run(create)).rejects.toThrow('lock failed');
      expect(tokens.createTokenFromRawTransaction).not.toHaveBeenCalled();
      expect(persistence.saveTransaction).not.toHaveBeenCalled();
    });

    it('recounts each replaced creator once; saving already recounted its own', async () => {
      persistence.cleanupOldTransactions.mockResolvedValue([
        'ak_old',
        'ak_trader',
        'ak_old',
        '',
      ]);

      await run(create);

      expect(
        persistence.refreshAccountFromTransactions.mock.calls.map(
          ([address]) => address,
        ),
      ).toEqual(['ak_old']);
    });

    it('is still stored when recounting a replaced creator fails', async () => {
      persistence.cleanupOldTransactions.mockResolvedValue(['ak_old']);
      persistence.refreshAccountFromTransactions.mockRejectedValue(
        new Error('insert failed'),
      );

      expect(await run(create)).toMatchObject({
        savedTransaction: { id: 1 },
      });
    });
  });

  describe('after a live trade commits', () => {
    it('the new price is saved before the balance change is announced', async () => {
      let finishRefresh: () => void;
      tokens.refreshTokenPrice.mockReturnValue(
        new Promise<void>((resolve) => (finishRefresh = resolve)),
      );

      const processing = run(buy);
      await new Promise(setImmediate);
      expect(tokens.refreshTokenPrice).toHaveBeenCalledWith(token);
      expect(emitBalanceChanged).not.toHaveBeenCalled();
      expect(tokens.updateTokenTrendingScore).not.toHaveBeenCalled();

      finishRefresh();
      await processing;
      expect(emitBalanceChanged).toHaveBeenCalledTimes(1);
      expect(tokens.updateTokenTrendingScore).toHaveBeenCalledWith(token);
    });

    it('a failing trending score does not fail the trade', async () => {
      tokens.updateTokenTrendingScore.mockRejectedValue(new Error('no score'));

      expect(await run(buy)).toMatchObject({ savedTransaction: { id: 1 } });
    });
  });
});
