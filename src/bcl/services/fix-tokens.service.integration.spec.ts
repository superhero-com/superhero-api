import 'dotenv/config';
import { Contract } from '@aeternity/aepp-sdk';
import { Logger } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { createFakeTokenChain } from '@/test/harness/fake-token-chain';
import { Token } from '@/tokens/entities/token.entity';
import { TokensService } from '@/tokens/tokens.service';
import { FixTokensService } from './fix-tokens.service';

const d = process.env.DB_HOST ? describe : describe.skip;

d('FixTokensService (integration)', () => {
  let db: IsolatedDb;
  let chain: ReturnType<typeof createFakeTokenChain>;
  let service: FixTokensService;

  const tokens = () => db.dataSource.getRepository(Token);
  const store = (...rows: (Partial<Token> & { sale_address: string })[]) =>
    tokens().insert(
      rows.map((row) => ({
        name: row.sale_address,
        symbol: row.sale_address,
        ...row,
      })),
    );
  const read = async <K extends keyof Token>(sale: string, field: K) =>
    (await tokens().findOneBy({ sale_address: sale }))[field];
  /** Sales whose contract was loaded, in order. */
  const visited = () => [
    ...new Set(
      chain.reads
        .map((call) => call.split(' '))
        .filter(
          ([name, address]) =>
            name === 'load' && chain.sales.some(({ sale }) => sale === address),
        )
        .map(([, address]) => address),
    ),
  ];
  /** Runs `work` while the token table cannot be read. */
  const withoutTokens = async (work: () => Promise<void>) => {
    await db.dataSource.query('ALTER TABLE token RENAME TO token_away');
    try {
      await work();
    } finally {
      await db.dataSource.query('ALTER TABLE token_away RENAME TO token');
    }
  };

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      entities: [Token, Tx],
      migrations: [],
    });
    await db.dataSource.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query('TRUNCATE token, txs');
    chain = createFakeTokenChain('ct_factory');
    jest
      .spyOn(Contract, 'initialize')
      .mockImplementation(chain.initialize as any);
    jest.spyOn(globalThis, 'fetch').mockImplementation(chain.fetch);
    const stub = {} as any;
    service = new FixTokensService(
      tokens(),
      new TokensService(
        tokens(),
        stub,
        stub,
        stub,
        stub,
        stub,
        { sdk: chain.sdk } as any,
        { handleTokenUpdated: () => undefined } as any,
        { getPriceData: async (ae: BigNumber) => ({ ae }) } as any,
        stub,
        stub,
        stub,
        { mark: async () => 1 } as any,
      ),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('fixTokensAddresses', () => {
    it('stores the missing token addresses, largest supply first', async () => {
      await store(
        { sale_address: 'ct_small', total_supply: new BigNumber(9) },
        { sale_address: 'ct_large', total_supply: new BigNumber(10) },
        { sale_address: 'ct_known', address: 'ct_kept' },
      );
      ['ct_small', 'ct_large', 'ct_known'].forEach((sale) =>
        chain.addSale(sale),
      );

      await service.fixTokensAddresses();

      expect(await read('ct_small', 'address')).toBe('ct_aex9_small');
      expect(await read('ct_large', 'address')).toBe('ct_aex9_large');
      expect(await read('ct_known', 'address')).toBe('ct_kept');
      expect(visited()).toEqual(['ct_large', 'ct_small']);
    });

    it('keeps a token it cannot read and goes on with the others', async () => {
      await store(
        { sale_address: 'ct_first', total_supply: new BigNumber(2) },
        { sale_address: 'ct_second', total_supply: new BigNumber(1) },
      );
      chain.addSale('ct_first');
      chain.addSale('ct_second');
      const update = jest
        .spyOn(tokens(), 'update')
        .mockRejectedValueOnce(new Error('connection lost'));

      await service.fixTokensAddresses();
      expect(update).toHaveBeenCalledTimes(2);
      expect(await read('ct_first', 'address')).toBeNull();
      expect(await read('ct_second', 'address')).toBe('ct_aex9_second');

      await service.fixTokensAddresses();
      expect(await read('ct_first', 'address')).toBe('ct_aex9_first');
    });

    it('takes 100 tokens at a time', async () => {
      const sales = Array.from({ length: 101 }, (_, i) => `ct_${i}`);
      await store(...sales.map((sale_address) => ({ sale_address })));
      sales.forEach((sale) => chain.addSale(sale));

      await service.fixTokensAddresses();

      expect(visited()).toHaveLength(100);
    });

    it('runs again after the tokens could not be read', async () => {
      await store({ sale_address: 'ct_sale' });
      chain.addSale('ct_sale');

      await withoutTokens(() => service.fixTokensAddresses());
      await service.fixTokensAddresses();

      expect(await read('ct_sale', 'address')).toBe('ct_aex9_sale');
    });
  });

  describe('fixTokensWithNoPrice', () => {
    const price = async (sale: string) => (await read(sale, 'price')).toFixed();

    it('stores the missing prices, newest token first', async () => {
      await store(
        { sale_address: 'ct_old', created_at: new Date('2026-01-01') },
        { sale_address: 'ct_new', created_at: new Date('2026-01-02') },
        { sale_address: 'ct_priced', price: new BigNumber(7) },
      );
      ['ct_old', 'ct_new', 'ct_priced'].forEach((sale) =>
        chain.addSale(sale, { price: 2n * 10n ** 18n }),
      );

      await service.fixTokensWithNoPrice();

      expect(await price('ct_old')).toBe('2');
      expect(await price('ct_new')).toBe('2');
      expect(await price('ct_priced')).toBe('7');
      expect(visited()).toEqual(['ct_new', 'ct_old']);
    });

    it('takes 100 tokens at a time', async () => {
      const sales = Array.from({ length: 101 }, (_, i) => `ct_${i}`);
      await store(...sales.map((sale_address) => ({ sale_address })));
      sales.forEach((sale) => chain.addSale(sale));

      await service.fixTokensWithNoPrice();

      expect(visited()).toHaveLength(100);
    });

    // It also runs unawaited at startup, where a rejection would end the process.
    it('runs again after the tokens could not be read', async () => {
      await store({ sale_address: 'ct_sale' });
      chain.addSale('ct_sale', { price: 10n ** 18n });

      await withoutTokens(() => service.fixTokensWithNoPrice());
      await service.fixTokensWithNoPrice();

      expect(await price('ct_sale')).toBe('1');
    });

    it('starts when the app does', async () => {
      await store({ sale_address: 'ct_sale' });
      chain.addSale('ct_sale', { price: 10n ** 18n });

      const run = jest.spyOn(service, 'fixTokensWithNoPrice');

      service.onModuleInit();
      await run.mock.results[0].value;

      expect(await price('ct_sale')).toBe('1');
    });
  });

  it.each(['fixTokensAddresses', 'fixTokensWithNoPrice'] as const)(
    '%s skips a run while another one works',
    async (job) => {
      await store({ sale_address: 'ct_sale' });
      const sale = chain.addSale('ct_sale');
      let finish: () => void;
      const reading = new Promise<void>((started) => {
        jest.spyOn(Contract, 'initialize').mockImplementationOnce((async (
          options: any,
        ) => {
          started();
          await new Promise<void>((resolve) => (finish = resolve));
          return chain.initialize(options);
        }) as any);
      });

      const first = service[job]();
      await reading;
      await service[job]();
      expect(chain.reads).toEqual([]);

      finish();
      await first;
      expect(chain.reads).toContain(`load ${sale.sale}`);
    },
  );

  describe('fixTokensWithNoCollection', () => {
    const storeTxs = (...txs: [hash: string, fn: string, args: unknown[]][]) =>
      db.dataSource.getRepository(Tx).insert(
        txs.map(([hash, fn, args], i) => ({
          hash,
          block_hash: 'kh_1',
          block_height: 1,
          micro_index: String(i),
          micro_time: String(i),
          signatures: [],
          type: 'ContractCallTx',
          function: fn,
          raw: { arguments: args },
        })),
      );

    it('stores the collection named in the call that created the token', async () => {
      await store(
        { sale_address: 'ct_legacy', create_tx_hash: 'th_legacy' },
        {
          sale_address: 'ct_known',
          create_tx_hash: 'th_known',
          collection: 'KEPT',
        },
        { sale_address: 'ct_no_argument', create_tx_hash: 'th_no_argument' },
        { sale_address: 'ct_other_call', create_tx_hash: 'th_other_call' },
        { sale_address: 'ct_no_tx', create_tx_hash: 'th_gone' },
      );
      const args = [{ value: 'WORDS' }, { value: 'NAME' }];
      await storeTxs(
        ['th_legacy', 'create_community', args],
        ['th_known', 'create_community', args],
        ['th_no_argument', 'create_community', []],
        ['th_other_call', 'buy', args],
      );

      await service.fixTokensWithNoCollection();

      expect(await read('ct_legacy', 'collection')).toBe('WORDS');
      expect(await read('ct_known', 'collection')).toBe('KEPT');
      expect(await read('ct_no_argument', 'collection')).toBeNull();
      expect(await read('ct_other_call', 'collection')).toBeNull();
      expect(await read('ct_no_tx', 'collection')).toBeNull();
    });

    it('skips a run while another one works', async () => {
      const query = jest.spyOn(tokens(), 'query');

      await Promise.all([
        service.fixTokensWithNoCollection(),
        service.fixTokensWithNoCollection(),
      ]);

      expect(query).toHaveBeenCalledTimes(1);
    });

    it('fills up to 10,000 tokens a run', async () => {
      await db.dataSource.query(
        `INSERT INTO token (sale_address, name, symbol, create_tx_hash)
         SELECT 'ct_' || i, i, i, 'th_' || i FROM generate_series(1, 10001) i`,
      );
      await db.dataSource.query(
        `INSERT INTO txs (hash, block_hash, block_height, micro_index, micro_time,
                          signatures, type, function, raw)
         SELECT 'th_' || i, 'kh_1', 1, i, i, '[]', 'ContractCallTx',
                'create_community', '{"arguments": [{"value": "WORDS"}]}'
         FROM generate_series(1, 10001) i`,
      );
      // Without statistics the planner can pick a join that takes seconds.
      await db.dataSource.query('ANALYZE token, txs');

      await service.fixTokensWithNoCollection();

      expect(await tokens().countBy({ collection: 'WORDS' })).toBe(10_000);
    }, 30_000);

    it('runs again after the tokens could not be read', async () => {
      await store({ sale_address: 'ct_sale', create_tx_hash: 'th_sale' });
      await storeTxs(['th_sale', 'create_community', [{ value: 'WORDS' }]]);

      await withoutTokens(() => service.fixTokensWithNoCollection());
      await service.fixTokensWithNoCollection();

      expect(await read('ct_sale', 'collection')).toBe('WORDS');
    });
  });
});
