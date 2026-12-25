import 'dotenv/config';
import { Contract } from '@aeternity/aepp-sdk';
import { BaseSchema1718900000000 } from '@/migrations/1718900000000-BaseSchema';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { DEX_CONTRACTS } from '../config/dex-contracts.config';
import { DexTokenSummary } from '../entities/dex-token-summary.entity';
import { DexToken } from '../entities/dex-token.entity';
import { PairSummary } from '../entities/pair-summary.entity';
import { PairTransaction } from '../entities/pair-transaction.entity';
import { Pair } from '../entities/pair.entity';
import { PairService } from './pair.service';

const d = process.env.DB_HOST ? describe : describe.skip;

d('PairService on chain and database (integration)', () => {
  let db: IsolatedDb;
  let service: PairService;
  let onChain: Record<
    string,
    { tokens: [string, string]; reserves: [bigint, bigint] }
  >;
  /** The contracts loaded and calls made, such as `load ct_pair`. */
  let reads: string[];

  const pairs = () => db.dataSource.getRepository(Pair);
  const store = (address: string, token0: string, token1: string, extra = {}) =>
    pairs().save({
      address,
      token0: { address: token0 },
      token1: { address: token1 },
      ...extra,
    });
  // Loaded the way the price sync loads it.
  const load = (address: string) =>
    pairs().findOne({
      where: { address },
      relations: { token0: true, token1: true },
    });
  const stored = async (address: string) =>
    (
      await db.dataSource.query(
        `SELECT token0_address, token1_address, reserve0, reserve1,
                total_supply, ratio0::float, ratio1::float
         FROM pairs WHERE address = $1`,
        [address],
      )
    )[0];

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Pair, DexToken, PairTransaction, PairSummary, DexTokenSummary],
      migrations: [BaseSchema1718900000000],
    });
    await db.dataSource.runMigrations();
    await db.dataSource.getRepository(DexToken).save(
      ['ct_wae', 'ct_rpt', 'ct_other'].map((address) => ({
        address,
        name: address,
        symbol: address,
      })),
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query('DELETE FROM pairs');
    onChain = {
      ct_pair: {
        tokens: ['ct_rpt', 'ct_wae'],
        reserves: [651429078341558327854687n, 5170855094038597954340n],
      },
    };
    reads = [];
    const read = (name: string, address: string, value: unknown) => {
      reads.push(`${name} ${address}`);
      return Promise.resolve({ decodedResult: value });
    };
    jest.spyOn(Contract, 'initialize').mockImplementation((async ({
      address,
    }: {
      address: string;
    }) => {
      reads.push(`load ${address}`);
      if (address === DEX_CONTRACTS.factory) {
        return {
          get_pair: (...tokens: string[]) =>
            read(
              'get_pair',
              tokens.join(),
              Object.keys(onChain).find((pair) =>
                tokens.every((token) => onChain[pair].tokens.includes(token)),
              ),
            ),
          get_all_pairs: () =>
            read('get_all_pairs', address, Object.keys(onChain)),
        };
      }
      const { tokens, reserves } = onChain[address];
      return {
        token0: () => read('token0', address, tokens[0]),
        token1: () => read('token1', address, tokens[1]),
        total_supply: () => read('total_supply', address, 30n),
        get_reserves: () =>
          read('get_reserves', address, {
            reserve0: reserves[0],
            reserve1: reserves[1],
          }),
      };
    }) as any);
    service = new PairService(pairs(), {
      sdk: { getContext: () => ({}) },
    } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('syncPairFromChain', () => {
    it('stores the fresh reserves, supply and ratios of a pair', async () => {
      onChain.ct_pair.reserves = [10n, 40n];
      await store('ct_pair', 'ct_rpt', 'ct_wae', { reserve0: 1, reserve1: 1 });

      await service.syncPairFromChain(await load('ct_pair'));

      expect(await stored('ct_pair')).toEqual({
        token0_address: 'ct_rpt',
        token1_address: 'ct_wae',
        reserve0: '10',
        reserve1: '40',
        total_supply: '30',
        ratio0: 0.25,
        ratio1: 4,
      });
    });

    it('puts tokens stored in the order of the router call back into the order of the pair', async () => {
      await store('ct_pair', 'ct_wae', 'ct_rpt', {
        reserve0: 682278,
        reserve1: 1683,
      });

      await service.syncPairFromChain(await load('ct_pair'));

      expect(await stored('ct_pair')).toMatchObject({
        token0_address: 'ct_rpt',
        token1_address: 'ct_wae',
        reserve0: '651429078341558327854687',
        reserve1: '5170855094038597954340',
      });
    });

    it.each([
      ['ct_rpt', 'ct_other'],
      ['ct_other', 'ct_wae'],
      ['ct_wae', 'ct_other'],
    ])('leaves a row stored as %s/%s unchanged', async (token0, token1) => {
      await store('ct_pair', token0, token1);
      const before = await stored('ct_pair');

      await expect(
        service.syncPairFromChain(await load('ct_pair')),
      ).rejects.toThrow(
        `Pair ct_pair is stored as ${token0}/${token1} but holds ct_rpt/ct_wae`,
      );
      expect(await stored('ct_pair')).toEqual(before);
    });

    it.each([
      [[0n, 40n], 0, 0],
      [[10n, 0n], 0, 0],
      [[0n, 0n], 0, 0],
      [[1n, 1n], 1, 1],
    ])(
      'stores the ratios of reserves of %s as %s and %s',
      async (reserves, ratio0, ratio1) => {
        onChain.ct_pair.reserves = reserves as [bigint, bigint];
        await store('ct_pair', 'ct_rpt', 'ct_wae', { ratio0: 7, ratio1: 7 });

        await service.syncPairFromChain(await load('ct_pair'));

        expect(await stored('ct_pair')).toMatchObject({ ratio0, ratio1 });
      },
    );

    it('reads the reserves every time but the tokens only once', async () => {
      await store('ct_pair', 'ct_rpt', 'ct_wae');

      await service.syncPairFromChain(await load('ct_pair'));
      reads = [];
      await service.syncPairFromChain(await load('ct_pair'));

      expect(reads.sort()).toEqual([
        'get_reserves ct_pair',
        'total_supply ct_pair',
      ]);
    });
  });

  describe('the pairs of the factory', () => {
    it('remembers a pair for both orders of its tokens', async () => {
      const find = (a: string, b: string) =>
        service.getFactoryPairAddress(a, b);

      expect(await find('ct_rpt', 'ct_wae')).toBe('ct_pair');
      expect(await find('ct_wae', 'ct_rpt')).toBe('ct_pair');

      expect(reads).toEqual([
        `load ${DEX_CONTRACTS.factory}`,
        'get_pair ct_rpt,ct_wae',
      ]);
    });

    it('finds a pair created after the first question', async () => {
      const find = () => service.getFactoryPairAddress('ct_wae', 'ct_other');

      expect(await find()).toBeNull();
      onChain.ct_new = { tokens: ['ct_other', 'ct_wae'], reserves: [0n, 0n] };
      expect(await find()).toBe('ct_new');
    });

    it('lists every pair', async () => {
      onChain.ct_new = { tokens: ['ct_other', 'ct_wae'], reserves: [0n, 0n] };

      expect(await service.getFactoryPairAddresses()).toEqual(
        new Set(['ct_pair', 'ct_new']),
      );
    });
  });

  it('keeps the 100 pair contracts used last', async () => {
    const use = async (id: number) => {
      const address = `ct_${id}`;
      onChain[address] = { tokens: ['ct_rpt', 'ct_wae'], reserves: [1n, 1n] };
      jest.spyOn(Date, 'now').mockReturnValue(++now);
      reads = [];
      await service.getPairContract({ address } as Pair);
      return reads.length > 0;
    };
    let now = 0;
    for (let id = 1; id <= 100; id++) await use(id);

    // 1 is used again, so the 101st contract takes the place of 2.
    expect(await use(1)).toBe(false);
    expect(await use(101)).toBe(true);
    expect(await use(1)).toBe(false);
    expect(await use(3)).toBe(false);
    expect(await use(2)).toBe(true);
  });

  it('serves the swap paths of a new pair 30 s later at the latest', async () => {
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const found = async () => {
      const { paths } = await service.findSwapPaths('ct_rpt', 'ct_wae');
      return paths.length;
    };

    expect(await found()).toBe(0);
    await store('ct_pair', 'ct_rpt', 'ct_wae');
    now.mockReturnValue(start + 29_999);
    expect(await found()).toBe(0);
    now.mockReturnValue(start + 30_000);
    expect(await found()).toBe(1);
  });
});
