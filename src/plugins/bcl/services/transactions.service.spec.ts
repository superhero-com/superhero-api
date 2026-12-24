import { toAe } from '@aeternity/aepp-sdk';
import { Logger } from '@nestjs/common';
import {
  BCL_FACTORY_ADDRESS,
  buyLog,
  loadFactoryContract,
  MAINNET_BUY_LOG,
  PROTOCOL_TOKEN,
  sellLog,
} from '@/test/harness/bcl-events';
import { TransactionsService } from './transactions.service';

type DecodingContract = { $decodeEvents: (...args: any[]) => any[] };

const TOKEN = {
  factory_address: BCL_FACTORY_ADDRESS,
  collection: 'WORDS-ak_owner',
} as any;
const ae = (value: string) =>
  `${BigInt(Math.round(Number(value) * 1e6))}${'0'.repeat(12)}`;

const factoryService = (contract: DecodingContract) => ({
  loadFactory: jest.fn().mockResolvedValue({ contract }),
  getCurrentFactory: async () => ({
    address: BCL_FACTORY_ADDRESS,
    bctsl_aex9_address: PROTOCOL_TOKEN,
    collections: { 'WORDS-ak_owner': {} },
  }),
});

/** What the service reads out of a transaction, as plain decimals in AE. */
async function read(contract: DecodingContract, tx: any) {
  const service = new TransactionsService(factoryService(contract) as any);
  const decoded = await service.decodeTxEvents(TOKEN, {
    hash: 'th_trade',
    ...tx,
  });
  const { _should_revalidate, ...amounts } =
    await service.parseTransactionData(decoded);
  const priceChange = decoded.raw.decodedData.find(
    ({ name }) => name === 'PriceChange',
  );
  return {
    ...Object.fromEntries(
      Object.entries(amounts).map(([name, value]) => [name, value.toFixed()]),
    ),
    /** The buy price before and after the trade. */
    prices: priceChange?.args.slice(0, 2).map((price) => toAe(price)),
    unreadable: _should_revalidate,
  };
}

describe('TransactionsService', () => {
  let abi: DecodingContract;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    abi = (await loadFactoryContract()) as unknown as DecodingContract;
  });

  // The raw-log decoder stands in when the ABI recognises none of the events,
  // so both have to read the same trade.
  describe.each([
    ['the contract ABI', () => abi],
    ['the raw log', () => ({ $decodeEvents: () => [] })],
  ])('reading a trade through %s', (_label, contract) => {
    it('takes the amounts of a mainnet buy from its events', async () => {
      expect(
        await read(contract(), {
          function: 'buy',
          raw: {
            // What the buyer sent. The contract returned 76.41 AE of it.
            amount: '2623465671425593454831',
            arguments: [{ type: 'int', value: '11962663847953000000000000' }],
            log: MAINNET_BUY_LOG,
          },
        }),
      ).toEqual({
        amount: '2547.054049927760635758',
        volume: '11962663.847953',
        total_supply: '25128904.695906',
        protocol_reward: '2547054.049927760635758',
        prices: ['0.000141527277303427', '0.000287210567725881'],
        unreadable: false,
      });
    });

    it('reads a creation with an initial buy', async () => {
      expect(
        await read(contract(), {
          function: 'create_community',
          raw: {
            amount: ae('21'),
            arguments: [
              { type: 'string', value: 'WORDS-ak_owner' },
              { type: 'string', value: 'CUL' },
              { type: 'int', value: ae('2000000') },
            ],
            log: buyLog({
              amount: '20.4',
              volume: '2000000',
              supply: '0',
              reward: '20400',
              price: ['0.0000001', '0.00002'],
            }),
          },
        }),
      ).toEqual({
        amount: '20.4',
        volume: '2000000',
        total_supply: '2000000',
        protocol_reward: '20400',
        prices: ['0.0000001', '0.00002'],
        unreadable: false,
      });
    });

    it('reads a sell', async () => {
      expect(
        await read(contract(), {
          function: 'sell',
          raw: {
            amount: '0',
            arguments: [
              { type: 'int', value: ae('9931') },
              { type: 'int', value: ae('0.11') },
            ],
            log: sellLog({
              amount: '0.117',
              volume: '9931',
              supply: '1180467',
              price: ['0.000012', '0.000011'],
            }),
          },
        }),
      ).toEqual({
        amount: '0.117',
        volume: '9931',
        total_supply: '1170536',
        protocol_reward: '0',
        prices: ['0.000012', '0.000011'],
        unreadable: false,
      });
    });

    it('recognises the reward when an older protocol token paid it', async () => {
      const log = buyLog({
        amount: '0.5',
        volume: '18',
        supply: '28269.8',
        reward: '500',
        price: ['0.01', '0.02'],
      }).map((entry) =>
        entry.address === PROTOCOL_TOKEN
          ? {
              ...entry,
              address: 'ct_2fKygkEXvyH1PKesu3sGhFgnZ6t6fAv7hbJuSgTwbk5ztHo4uX',
            }
          : entry,
      );

      expect(
        await read(contract(), {
          function: 'buy',
          raw: {
            amount: ae('0.6'),
            arguments: [{ type: 'int', value: ae('18') }],
            log,
          },
        }),
      ).toMatchObject({ protocol_reward: '500', volume: '18', amount: '0.5' });
    });

    it.each(['buy', 'sell', 'create_community'])(
      'reports a %s without events as unreadable',
      async (fn) => {
        expect(
          await read(contract(), {
            function: fn,
            raw: { amount: ae('1'), arguments: [], log: [] },
          }),
        ).toMatchObject({ amount: '0', volume: '0', unreadable: true });
      },
    );
  });

  describe('loading the factory', () => {
    const tx = {
      hash: 'th_trade',
      function: 'buy',
      raw: { log: MAINNET_BUY_LOG },
    } as any;

    it('is retried', async () => {
      const factory = factoryService(abi);
      factory.loadFactory
        .mockRejectedValueOnce(new Error('node timeout'))
        .mockRejectedValueOnce(new Error('node timeout'));

      const decoded = await new TransactionsService(
        factory as any,
      ).decodeTxEvents(TOKEN, tx);

      expect(decoded.raw.decodedData.map(({ name }) => name)).toContain('Buy');
    });

    it('leaves the transaction undecoded when it keeps failing', async () => {
      const factory = factoryService(abi);
      factory.loadFactory.mockRejectedValue(new Error('node down'));

      expect(
        await new TransactionsService(factory as any).decodeTxEvents(TOKEN, tx),
      ).toEqual(tx);
    });

    it('is not attempted for a token without a factory', async () => {
      const factory = factoryService(abi);
      const service = new TransactionsService(factory as any);

      expect(await service.decodeTxEvents({} as any, tx)).toEqual(tx);
      expect(await service.decodeTxEvents(null, tx)).toEqual(tx);
      expect(factory.loadFactory).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['of the current factory', { ...TOKEN, collection: 'OLD' }, true],
    ['of a listed collection', { ...TOKEN, factory_address: 'ct_old' }, true],
    ['of neither', { factory_address: 'ct_old', collection: 'OLD' }, false],
    ['that is missing', null, false],
  ])('supports a token %s: %s', async (_label, token, supported) => {
    expect(
      await new TransactionsService(
        factoryService(abi) as any,
      ).isTokenSupportedCollection(token as any),
    ).toBe(supported);
  });
});
