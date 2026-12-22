import { Logger } from '@nestjs/common';
import {
  BCL_FACTORY_ADDRESS,
  buyLog,
  loadFactoryContract,
  MAINNET_BUY_LOG,
  PROTOCOL_TOKEN,
  sellLog,
} from '@/test/harness/bcl-events';
import { Token } from '@/tokens/entities/token.entity';
import { TransactionService } from './transaction.service';

// Storing trades is covered by transaction.service.integration.spec.ts.
describe('TransactionService', () => {
  const loadFactory = jest.fn();
  const getCurrentFactory = jest.fn();
  const getToken = jest.fn();
  const createTokenFromRawTransaction = jest.fn();
  let service: TransactionService;

  beforeEach(async () => {
    const contract = await loadFactoryContract();
    loadFactory.mockReset().mockResolvedValue({ contract });
    getCurrentFactory.mockReset().mockResolvedValue({
      address: BCL_FACTORY_ADDRESS,
      collections: { 'WORDS-ak_1': {} },
    });
    service = new TransactionService(
      { loadFactory, getCurrentFactory } as any,
      {} as any,
      { getToken, createTokenFromRawTransaction } as any,
      {} as any,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('reading a trade from its contract events', () => {
    const token = { factory_address: BCL_FACTORY_ADDRESS } as Token;

    const read = async (fn: string, log: unknown[]) => {
      const decoded = await service.decodeTransactionData(token, {
        tx: { function: fn, log },
      } as any);
      const { _should_revalidate, ...amounts } =
        await service.parseTransactionData(decoded);
      return {
        _should_revalidate,
        ...Object.fromEntries(
          Object.entries(amounts).map(([key, value]) => [key, value.toFixed()]),
        ),
      };
    };

    // The synthetic log repeats the amounts of the mainnet one.
    it.each([
      ['buy', MAINNET_BUY_LOG],
      [
        'create_community',
        buyLog({
          amount: '2547.054049927760635758',
          volume: '11962663.847953',
          supply: '13166240.847953',
          reward: '2547054.049927760635758',
          price: ['0.000141527277303427', '0.000287210567725881'],
        }),
      ],
    ])('a %s adds the bought volume to the supply', async (fn, log) => {
      expect(await read(fn, log)).toEqual({
        amount: '2547.054049927760635758',
        volume: '11962663.847953',
        total_supply: '25128904.695906',
        protocol_reward: '2547054.049927760635758',
        _should_revalidate: false,
      });
    });

    it('a sell takes the sold volume off the supply and earns no reward', async () => {
      const log = sellLog({
        amount: '1.5',
        volume: '40',
        supply: '100',
        price: ['0.05', '0.03'],
      });

      expect(await read('sell', log)).toEqual({
        amount: '1.5',
        volume: '40',
        total_supply: '60',
        protocol_reward: '0',
        _should_revalidate: false,
      });
    });

    it('a create_community without an initial buy has no amounts', async () => {
      const mints = buyLog({
        amount: '1',
        volume: '1',
        supply: '0',
        reward: '1',
        price: ['1', '1'],
      }).filter(({ address }) => address === PROTOCOL_TOKEN);
      expect(mints).toHaveLength(1);

      expect(await read('create_community', mints)).toEqual({
        amount: '0',
        volume: '0',
        total_supply: '0',
        protocol_reward: '0',
        _should_revalidate: false,
      });
    });

    it('a trade without readable events is marked for another look', async () => {
      expect(await read('buy', [])).toMatchObject({
        volume: '0',
        _should_revalidate: true,
      });
    });

    describe('when the factory contract cannot be loaded', () => {
      const tx = { tx: { function: 'sell', log: [] } } as any;

      it('recovers from a passing failure', async () => {
        loadFactory.mockRejectedValueOnce(new Error('chain down'));

        expect(
          (await service.decodeTransactionData(token, tx)).tx.decodedData,
        ).toEqual([]);
      });

      it('returns the call undecoded in the end', async () => {
        jest.spyOn(Logger.prototype, 'error').mockImplementation();
        loadFactory.mockRejectedValue(new Error('chain down'));

        await expect(service.decodeTransactionData(token, tx)).resolves.toBe(
          tx,
        );
      });
    });
  });

  // The integration spec shows the sale survives; this, that no token is touched.
  it("ignores another contract's create_community before looking up its token", async () => {
    const forged = {
      hash: 'th_forged',
      tx: {
        function: 'create_community',
        contractId: 'ct_attacker',
        return: { value: [{ value: 'ct_dao' }, { value: 'ct_sale' }] },
      },
    } as any;

    await expect(service.saveTransaction(forged)).resolves.toBeUndefined();

    expect(getToken).not.toHaveBeenCalled();
    expect(createTokenFromRawTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ['supports a token in one of the current collections', {}, true],
    ['rejects an unknown collection', { collection: 'OTHER-ak_1' }, false],
    ['rejects another factory', { factory_address: 'ct_previous' }, false],
  ])('%s', async (_, overrides, supported) => {
    const token = {
      factory_address: BCL_FACTORY_ADDRESS,
      collection: 'WORDS-ak_1',
      ...overrides,
    } as Token;

    await expect(service.isTokenSupportedCollection(token)).resolves.toBe(
      supported,
    );
  });
});
