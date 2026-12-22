import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AePricingService } from '@/ae-pricing/ae-pricing.service';
import { CoinPrice } from '@/ae-pricing/entities/coin-price.entity';
import { BaseSchema1718900000000 } from '@/migrations/1718900000000-BaseSchema';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { TEST_RATES } from '@/test/harness/transaction-prices';
import { DEX_CONTRACTS } from '../config/dex-contracts.config';
import { DexTokenSummary } from '../entities/dex-token-summary.entity';
import { DexToken } from '../entities/dex-token.entity';
import { PairSummary } from '../entities/pair-summary.entity';
import { PairTransaction } from '../entities/pair-transaction.entity';
import { Pair } from '../entities/pair.entity';
import { DexSyncService } from './dex-sync.service';
import { DexTokenSummaryService } from './dex-token-summary.service';
import { DexTokenService } from './dex-token.service';
import { PairHistoryService } from './pair-history.service';
import { PairSummaryService } from './pair-summary.service';
import { PairService } from './pair.service';

const d = process.env.DB_HOST ? describe : describe.skip;

const { wae: WAE } = DEX_CONTRACTS;
const units = (amount: number) => `${BigInt(amount) * 10n ** 18n}`;

type ChainPair = { token0: string; token1: string; reserves: [string, string] };

d('DexSyncService (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  // A second container's pool: a Postgres session may retake its own lock.
  let otherPool: DataSource;
  // The factory's pairs as the node reports them now.
  let chain: Record<string, ChainPair>;
  const { DISABLE_MDW_SYNC } = process.env;

  /** One API container: its own services over the shared database and chain. */
  const container = (source = ds) => {
    const pairs = new PairService(source.getRepository(Pair), {} as any);
    const readFactory = jest
      .spyOn(pairs, 'getFactoryPairAddresses')
      .mockImplementation(async () => new Set(Object.keys(chain)));
    jest.spyOn(pairs, 'getPairContract').mockImplementation(
      async ({ address }) =>
        ({
          token0: async () => ({ decodedResult: chain[address].token0 }),
          token1: async () => ({ decodedResult: chain[address].token1 }),
          total_supply: async () => ({ decodedResult: 1n }),
          get_reserves: async () => {
            const [reserve0, reserve1] = chain[address].reserves;
            return { decodedResult: { reserve0, reserve1 } };
          },
        }) as any,
    );
    const pricing = new AePricingService(
      {} as any,
      source.getRepository(CoinPrice),
    );
    const tokens = new DexTokenService(
      source.getRepository(DexToken),
      source.getRepository(Pair),
    );
    const tokenSummaries = new DexTokenSummaryService(
      source.getRepository(DexTokenSummary),
      source.getRepository(DexToken),
      source.getRepository(Pair),
      source,
      pricing,
      tokens,
    );
    const sync = new DexSyncService(
      source.getRepository(DexToken),
      source.getRepository(Pair),
      source,
      pairs,
      tokens,
      new PairSummaryService(
        source.getRepository(PairSummary),
        new PairHistoryService({} as any, source, pricing),
      ),
      pricing,
      tokenSummaries,
    );
    return { sync, readFactory, tokens, tokenSummaries };
  };

  const addTokens = (...addresses: string[]) =>
    ds.getRepository(DexToken).insert(
      addresses.map((address) => ({
        address,
        name: address,
        symbol: address,
        decimals: 18,
      })),
    );
  /** Stores a pair with these reserves, and lists it on chain unless told not to. */
  const addPair = async (
    address: string,
    [token0, amount0]: [string, number],
    [token1, amount1]: [string, number],
    { onChain = true } = {},
  ) => {
    await ds.getRepository(Pair).insert({
      address,
      token0: { address: token0 },
      token1: { address: token1 },
      reserve0: units(amount0) as any,
      reserve1: units(amount1) as any,
      ratio0: amount0 / amount1,
      ratio1: amount1 / amount0,
    });
    if (onChain) {
      chain[address] = {
        token0,
        token1,
        reserves: [units(amount0), units(amount1)],
      };
    }
  };
  const addSwap = (pair: string, volumes: [number, number], daysAgo: number) =>
    ds.getRepository(PairTransaction).insert({
      tx_hash: `th_${pair}_${daysAgo}`,
      pair: { address: pair },
      tx_type: 'swap_exact_ae_for_tokens',
      volume0: units(volumes[0]),
      volume1: units(volumes[1]),
      ratio0: '1',
      ratio1: '1',
      created_at: new Date(Date.now() - daysAgo * 86_400_000),
    });

  const aePrice = async (address: string) => {
    const { price } = await ds
      .getRepository(DexToken)
      .findOneByOrFail({ address });
    return price && String(price.ae);
  };

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      entities: [
        CoinPrice,
        DexToken,
        DexTokenSummary,
        Pair,
        PairSummary,
        PairTransaction,
      ],
      migrations: [BaseSchema1718900000000],
    });
    ds = db.dataSource;
    await ds.runMigrations();
    otherPool = await new DataSource(ds.options).initialize();
    await ds.getRepository(CoinPrice).insert({ rates: TEST_RATES as any });
  }, 60_000);

  afterAll(async () => {
    if (otherPool) await otherPool.destroy();
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    delete process.env.DISABLE_MDW_SYNC;
    chain = {};
    await ds.query('TRUNCATE dex_tokens, pairs, pair_transactions CASCADE');
    await addTokens(WAE, 'ct_a');
    await addPair('ct_pair_a', ['ct_a', 100], [WAE, 200]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (DISABLE_MDW_SYNC === undefined) delete process.env.DISABLE_MDW_SYNC;
    else process.env.DISABLE_MDW_SYNC = DISABLE_MDW_SYNC;
  });

  describe('prices', () => {
    it('follow the reserves on chain now, in every currency', async () => {
      chain.ct_pair_a.reserves = [units(100), units(500)];

      await container().sync.syncTokenPrices();

      const token = await ds
        .getRepository(DexToken)
        .findOneByOrFail({ address: 'ct_a' });
      expect(Number(token.price.ae)).toBe(5);
      expect(Number(token.price.usd)).toBeCloseTo(5 * TEST_RATES.usd, 12);
      expect(await aePrice(WAE)).toBe('1');
    });

    it('come from the direct AE pool, not an average with other routes', async () => {
      await addTokens('ct_mid');
      await addPair('ct_pair_a_mid', ['ct_a', 100], ['ct_mid', 100]);
      await addPair('ct_pair_mid', ['ct_mid', 100], [WAE, 900]);

      await container().sync.syncTokenPrices();

      expect(await aePrice('ct_a')).toBe('2');
    });

    it('are cleared once the only pool is drained', async () => {
      const { sync } = container();
      await sync.syncTokenPrices();
      expect(await aePrice('ct_a')).toBe('2');

      chain.ct_pair_a.reserves = ['0', '0'];
      await sync.syncTokenPrices();

      expect(await aePrice('ct_a')).toBeNull();
    });

    it('ignore what a contract outside the factory claims', async () => {
      await addTokens('ct_fake');
      await addPair('ct_forged', ['ct_fake', 1], [WAE, 1]);
      chain.ct_forged.reserves = [units(7), units(50)];
      const { sync, readFactory } = container();
      readFactory.mockResolvedValue(new Set(['ct_pair_a']));

      await sync.syncTokenPrices();

      const forged = await ds
        .getRepository(Pair)
        .findOneByOrFail({ address: 'ct_forged' });
      expect([forged.reserve0, forged.reserve1].map(String)).toEqual([
        units(1),
        units(1),
      ]);
      expect(await aePrice('ct_a')).toBe('2');
    });

    it('use the stored reserves when the factory cannot be read', async () => {
      chain.ct_pair_a.reserves = [units(100), units(500)];
      const { sync, readFactory } = container();
      readFactory.mockRejectedValue(new Error('socket hang up'));

      await sync.syncTokenPrices();

      expect(await aePrice('ct_a')).toBe('2');
    });
  });

  describe('one failure', () => {
    beforeEach(async () => {
      await addTokens('ct_b');
      await addPair('ct_pair_b', ['ct_b', 100], [WAE, 300]);
    });

    it('in a pair refresh leaves that pair as stored and refreshes the others', async () => {
      chain.ct_pair_a.reserves = [null, null];
      chain.ct_pair_a.token0 = 'ct_unexpected';
      chain.ct_pair_b.reserves = [units(100), units(700)];

      await container().sync.syncTokenPrices();

      expect(await aePrice('ct_a')).toBe('2');
      expect(await aePrice('ct_b')).toBe('7');
    });

    it('in a token leaves the others priced', async () => {
      const { sync, tokenSummaries } = container();
      const summarize =
        tokenSummaries.createOrUpdateSummary.bind(tokenSummaries);
      jest
        .spyOn(tokenSummaries, 'createOrUpdateSummary')
        .mockImplementation(async (address, options) => {
          if (address === 'ct_a') throw new Error('bad token');
          return summarize(address, options);
        });

      await sync.syncTokenPrices();

      expect(await aePrice('ct_b')).toBe('3');
    });
  });

  it('summarises the volume of tokens and pairs', async () => {
    await addSwap('ct_pair_a', [10, 20], 0);
    await addSwap('ct_pair_a', [1, 2], 3);

    await container().sync.syncTokenPrices();

    const volumes = ({ total_volume, change }: DexTokenSummary | PairSummary) =>
      [total_volume, change['24h'].volume, change['7d'].volume].map((volume) =>
        Number(volume.ae),
      );
    expect(
      volumes(
        await ds
          .getRepository(DexTokenSummary)
          .findOneByOrFail({ token_address: 'ct_a' }),
      ),
    ).toEqual([22, 20, 22]);
    expect(
      volumes(
        await ds
          .getRepository(PairSummary)
          .findOneByOrFail({ pair_address: 'ct_pair_a' }),
      ),
    ).toEqual([22, 20, 22]);
  });

  it('loads the pairs once, and prices a token once to store and once to summarise', async () => {
    await addTokens('ct_b');
    await addPair('ct_pair_ab', ['ct_a', 100], ['ct_b', 100]);
    const { sync, tokens } = container();
    const loadPairs = jest.spyOn(tokens, 'getAllPairsWithTokens');
    const priceToken = jest.spyOn(tokens, 'getTokenPriceWithLiquidityAnalysis');

    await sync.syncTokenPrices();

    expect(await aePrice('ct_b')).toBe('2');
    expect(loadPairs).toHaveBeenCalledTimes(1);
    for (const address of ['ct_a', 'ct_b']) {
      const priced = priceToken.mock.calls.filter(([of]) => of === address);
      expect(priced.length).toBeLessThanOrEqual(2);
    }
  });

  it('covers every token and pair when there are more than fit in one batch', async () => {
    const addresses = Array.from({ length: 101 }, (_, i) => `ct_many_${i}`);
    await addTokens(...addresses);
    for (const address of addresses) {
      await addPair(`pair_${address}`, [address, 1], [WAE, 4], {
        onChain: false,
      });
    }

    await container().sync.syncTokenPrices();

    const [{ priced }] = await ds.query(
      'SELECT COUNT(*)::int AS priced FROM dex_tokens WHERE price IS NOT NULL',
    );
    expect(priced).toBe(103);
    expect(await ds.getRepository(PairSummary).count()).toBe(102);
  }, 30_000);

  describe('the scheduled sync', () => {
    /** Holds a container's sync at its first chain read. */
    const holdSync = ({ sync, readFactory }: ReturnType<typeof container>) => {
      let release: () => void;
      let started: () => void;
      const reached = new Promise<void>((resolve) => (started = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      readFactory.mockImplementationOnce(async () => {
        started();
        await gate;
        return new Set(Object.keys(chain));
      });
      const tick = sync.scheduledPriceSync();
      return { reached, finish: () => (release(), tick) };
    };

    it('runs in one container at a time, and is free again afterwards', async () => {
      const first = container();
      const second = container(otherPool);
      const running = holdSync(first);
      await running.reached;

      await second.sync.scheduledPriceSync();
      expect(second.readFactory).not.toHaveBeenCalled();

      await running.finish();
      expect(await aePrice('ct_a')).toBe('2');
      await second.sync.scheduledPriceSync();
      expect(second.readFactory).toHaveBeenCalledTimes(1);
    });

    it('skips a tick while the previous one is still running, then runs again', async () => {
      const only = container();
      const running = holdSync(only);
      await running.reached;

      await only.sync.scheduledPriceSync();
      expect(only.readFactory).toHaveBeenCalledTimes(1);

      await running.finish();
      await only.sync.scheduledPriceSync();
      expect(only.readFactory).toHaveBeenCalledTimes(2);
    });

    it('survives a failed run and lets the next container in', async () => {
      const failing = container();
      jest
        .spyOn(failing.tokens, 'getAllPairsWithTokens')
        .mockRejectedValueOnce(new Error('connection lost'));

      await expect(failing.sync.scheduledPriceSync()).resolves.toBeUndefined();
      expect(await aePrice('ct_a')).toBeNull();

      await container(otherPool).sync.scheduledPriceSync();
      expect(await aePrice('ct_a')).toBe('2');
    });

    it('does nothing where live sync is disabled', async () => {
      process.env.DISABLE_MDW_SYNC = 'true';

      await container().sync.scheduledPriceSync();

      expect(await aePrice('ct_a')).toBeNull();
    });
  });
});
