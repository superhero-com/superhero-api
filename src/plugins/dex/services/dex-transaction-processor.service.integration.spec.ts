import 'dotenv/config';
import { Logger } from '@nestjs/common';
import routerAci from 'dex-contracts-v2/build/AedexV2Router.aci.json';
import { DataSource } from 'typeorm';
import { AePricingService } from '@/ae-pricing/ae-pricing.service';
import { CoinPrice } from '@/ae-pricing/entities/coin-price.entity';
import { ACTIVE_NETWORK, TX_FUNCTIONS } from '@/configs';
import { DEX_CONTRACTS } from '@/dex/config/dex-contracts.config';
import { DexTokenSummary } from '@/dex/entities/dex-token-summary.entity';
import { DexToken } from '@/dex/entities/dex-token.entity';
import { PairSummary } from '@/dex/entities/pair-summary.entity';
import { PairTransaction } from '@/dex/entities/pair-transaction.entity';
import { Pair } from '@/dex/entities/pair.entity';
import { DexTokenSummaryService } from '@/dex/services/dex-token-summary.service';
import { DexTokenService } from '@/dex/services/dex-token.service';
import { BaseSchema1718900000000 } from '@/migrations/1718900000000-BaseSchema';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { TEST_RATES } from '@/test/harness/transaction-prices';
import { SyncDirectionEnum } from '../../plugin.interface';
import { DexTransactionProcessorService } from './dex-transaction-processor.service';
import mainnetTxs from './__fixtures__/mainnet-router-txs.json';

jest.mock('@/configs/constants', () => ({
  ...jest.requireActual('@/configs/constants'),
  WAIT_TIME_WHEN_REQUEST_FAILED: 1,
}));
// The recorded transactions are mainnet ones, whatever network .env selects.
jest.mock('@/configs/network', () => {
  const actual = jest.requireActual('@/configs/network');
  return {
    ...actual,
    ACTIVE_NETWORK_ID: actual.NETWORK_ID_MAINNET,
    ACTIVE_NETWORK: actual.NETWORK_MAINNET,
  };
});

const d = process.env.DB_HOST ? describe : describe.skip;

const { wae: WAE, aeeth: AEETH } = DEX_CONTRACTS;
const RPT = 'ct_2U1usf3A8ZNUcZLkZe5rEoBTxk7eJvk9fcbRDNqmRiwXCHAYN';
const ABC = 'ct_7UfopTwsRuLGFEcsScbYgQ6YnySXuyMxQWhw6fjycnzS5Nyzq';
const WAE_RPT = 'ct_2uny6n3qLA1kgboiK4GBYmmdbQKvCCcgU2VvfrVwLiCc5gPFuP';
const WAE_ABC = 'ct_YtiVs9sGTqm8xoGgPt7iXNoXYTqMELvprUHXFbjpdZA1yQf5Z';
const WAE_AEETH = 'ct_2iV2XwSftHrigPZGLrTJkhpxYvRQCHRgQA9V8NiEkGNe5Vb8hB';
// Token order as each pair stores it on mainnet.
const FACTORY_PAIRS: Record<string, { token0: string; token1: string }> = {
  [WAE_RPT]: { token0: RPT, token1: WAE },
  [WAE_ABC]: { token0: ABC, token1: WAE },
  [WAE_AEETH]: { token0: WAE, token1: AEETH },
};
const SYNC =
  '24432301949580458371007546625426791671600583970925974457610567576514658171178';
const PAIR_BURN =
  '88978675868420964748173135996126183549496444525344394218626270832788081638717';

const swap = mainnetTxs.swapAeForRpt;
const removeLiquidity = mainnetTxs.removeLiquidityAeAbc;
const withLog = (tx: any, log: any[]) => ({ ...tx, raw: { ...tx.raw, log } });
const eventOf = (tx: any, address: string, topic0: string) =>
  tx.raw.log.find((e: any) => e.address === address && e.topics[0] === topic0);

// The swap as recorded: tokens and reserves in the pair's order (RPT/WAE),
// although the caller's path is WAE→RPT.
const SWAP_AMOUNTS = {
  reserve0: '651429078341558327854687',
  reserve1: '5170855094038597954340',
  volume0: '1506031712505378772',
  volume1: '10000000000000000',
};

d('DexTransactionProcessorService (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let service: DexTransactionProcessorService;
  let summaries: DexTokenSummaryService;
  let fetchMock: jest.SpyInstance;
  let pairService: Record<
    'getFactoryPairAddress' | 'getPairTokens' | 'pullPairData',
    jest.Mock
  >;

  const processTx = (tx: any) =>
    service.processTransaction(tx, SyncDirectionEnum.Live);
  const trade = (tx: { hash: string }) =>
    ds
      .getRepository(PairTransaction)
      .findOne({ where: { tx_hash: tx.hash }, relations: { pair: true } });
  const tradeCount = () => ds.getRepository(PairTransaction).count();
  const addTokens = (...addresses: string[]) =>
    ds.getRepository(DexToken).insert(
      addresses.map((address) => ({
        address,
        name: address,
        symbol: address,
        decimals: 18,
      })),
    );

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
    await ds.getRepository(CoinPrice).insert({ rates: TEST_RATES as any });
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await ds.query('TRUNCATE dex_tokens, pairs, pair_transactions CASCADE');
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected request'));
    // The chain reads. Like factory.get_pair: either token order, null for
    // tokens without a pair.
    pairService = {
      getFactoryPairAddress: jest.fn(
        async (a: string, b: string) =>
          Object.keys(FACTORY_PAIRS).find((pair) => {
            const { token0, token1 } = FACTORY_PAIRS[pair];
            return [a, b].sort().join() === [token0, token1].sort().join();
          }) ?? null,
      ),
      getPairTokens: jest.fn(async (pair: string) => FACTORY_PAIRS[pair]),
      pullPairData: jest.fn().mockResolvedValue(undefined),
    };
    summaries = new DexTokenSummaryService(
      ds.getRepository(DexTokenSummary),
      ds.getRepository(DexToken),
      ds.getRepository(Pair),
      ds,
      new AePricingService({} as any, ds.getRepository(CoinPrice)),
      new DexTokenService(ds.getRepository(DexToken), ds.getRepository(Pair)),
    );
    service = new DexTransactionProcessorService(
      ds.getRepository(DexToken),
      ds.getRepository(Pair),
      ds.getRepository(PairTransaction),
      // Enough of a node for Contract.initialize, so events decode for real.
      {
        sdk: {
          getContext: () => ({
            onNode: { getContract: async () => ({ active: true }) },
          }),
        },
      } as any,
      pairService as any,
      summaries,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('a mainnet trade', () => {
    beforeEach(() => addTokens(WAE, RPT, ABC, AEETH));

    it('is recorded in full for a swap', async () => {
      await processTx(swap);

      const stored = await trade(swap);
      expect(stored).toMatchObject({
        ...SWAP_AMOUNTS,
        account_address: swap.caller_id,
        block_height: swap.block_height,
        tx_type: 'swap_exact_ae_for_tokens',
        pair: { address: WAE_RPT },
        // Full precision: these exceed Number.MAX_SAFE_INTEGER.
        total_supply: '656599933435596925809027',
        ratio0: '125.98091930531591146608',
        ratio1: '0.00793770997635356862',
        swap_info: {
          amount0In: '250000000000000000',
          amount1In: SWAP_AMOUNTS.volume1,
          amount0Out: '1256031712505378772',
          amount1Out: '0',
        },
        pair_mint_info: null,
        created_at: new Date(Number(swap.micro_time)),
      });
    });

    it('is recorded without volume when liquidity is removed', async () => {
      await processTx(removeLiquidity);

      expect(await trade(removeLiquidity)).toMatchObject({
        pair: { address: WAE_ABC },
        reserve0: '3236906156230969387263',
        reserve1: '3377524193269355465624',
        volume0: '0',
        volume1: '0',
        swap_info: null,
        pair_mint_info: {
          type: 'PairBurn',
          amount0: '4414325263621543684',
          amount1: '4606092872399610827',
        },
      });
    });

    it('is recorded under the last hop of a multi-hop swap', async () => {
      // RPT → WAE → aeETH. The log is newest-first, so that hop's events
      // come first.
      const tx = mainnetTxs.swapRptForAeethViaWae;

      await processTx(tx);

      expect(await trade(tx)).toMatchObject({
        pair: { address: WAE_AEETH },
        reserve0: '28144949981655658672644',
        reserve1: '42822654626971121',
        volume0: '20495181913121965',
        volume1: '31089973869',
      });
      expect(await tradeCount()).toBe(1);
    });

    it('is stored once when it is processed again', async () => {
      await processTx(swap);
      await processTx(swap);

      expect(await tradeCount()).toBe(1);
      expect(await ds.getRepository(Pair).count()).toBe(1);
    });

    it('has zero ratios when it empties the pool', async () => {
      const emptied = {
        ...eventOf(removeLiquidity, WAE_ABC, SYNC),
        topics: [SYNC, '0', '0'],
      };

      await processTx(
        withLog(removeLiquidity, [emptied, ...removeLiquidity.raw.log]),
      );

      expect(await trade(removeLiquidity)).toMatchObject({
        reserve0: '0',
        reserve1: '0',
        ratio0: '0',
        ratio1: '0',
      });
    });
  });

  describe('the pair of a call to', () => {
    beforeEach(() => addTokens(WAE, RPT, ABC));

    const { functions } = (routerAci as any[]).find(
      (entry) => entry.contract?.name === 'AedexV2Router',
    ).contract;
    // Builds arguments by the router's parameter names, so the positions come
    // from its ACI rather than from the code under test.
    const callArgs = (fn: string, values: Record<string, unknown>) =>
      functions
        .find((f: any) => f.name === fn)
        .arguments.map(
          ({ name }: any) => values[name] ?? { type: 'int', value: 0 },
        );
    const contract = (value: string) => ({ type: 'contract', value });
    // Three tokens, so a first-hop lookup would find the ABC/WAE pair.
    const path = {
      path: { type: 'list', value: [ABC, WAE, RPT].map(contract) },
    };
    const tokens = { token_a: contract(WAE), token_b: contract(RPT) };
    const token = { token: contract(RPT) };

    it.each([
      [TX_FUNCTIONS.swap_exact_tokens_for_tokens, path],
      [TX_FUNCTIONS.swap_tokens_for_exact_tokens, path],
      [TX_FUNCTIONS.swap_exact_tokens_for_ae, path],
      [TX_FUNCTIONS.swap_tokens_for_exact_ae, path],
      [TX_FUNCTIONS.swap_exact_ae_for_tokens, path],
      [TX_FUNCTIONS.swap_ae_for_exact_tokens, path],
      [TX_FUNCTIONS.add_liquidity, tokens],
      [TX_FUNCTIONS.remove_liquidity, tokens],
      [TX_FUNCTIONS.add_liquidity_ae, token],
      [TX_FUNCTIONS.remove_liquidity_ae, token],
    ])('%s is read from its arguments', async (fn, values) => {
      const saved = await processTx({
        ...swap,
        function: fn,
        raw: { ...swap.raw, arguments: callArgs(fn, values) },
      });

      expect(saved.pair.address).toBe(WAE_RPT);
    });
  });

  // The log is newest-first; anyone in the call can emit pair-named events.
  describe('misleading events', () => {
    beforeEach(() => addTokens(WAE, RPT, ABC));

    const forged = (tx: any, pair: string, topic0: string, from: string) => ({
      ...eventOf(tx, pair, topic0),
      address: from,
    });

    it.each([
      [
        // e.g. the input token calls pair.sync() while the router moves it.
        'an older Sync of the pair itself',
        (log: any[]) => [
          ...log,
          { ...eventOf(swap, WAE_RPT, SYNC), topics: [SYNC, '1', '1'] },
        ],
      ],
      [
        'a newer Sync from another contract',
        (log: any[]) => [
          {
            ...forged(swap, WAE_RPT, SYNC, 'ct_attacker'),
            topics: [SYNC, '1', '999999999999999999999999999'],
          },
          ...log,
        ],
      ],
      [
        'a PairBurn from a swap callback',
        ([swapTokens, sync, ...rest]: any[]) => [
          swapTokens,
          sync,
          forged(removeLiquidity, WAE_ABC, PAIR_BURN, 'ct_callback'),
          ...rest,
        ],
      ],
    ])('do not change a swap: %s', async (_label, tamper) => {
      await processTx(withLog(swap, tamper(swap.raw.log)));

      expect(await trade(swap)).toMatchObject({
        ...SWAP_AMOUNTS,
        pair_mint_info: null,
      });
    });

    it('do not change a liquidity removal: the token emits after the pair burns', async () => {
      await processTx(
        withLog(removeLiquidity, [
          {
            ...forged(removeLiquidity, WAE_ABC, SYNC, ABC),
            topics: [SYNC, '1', '1'],
          },
          forged(removeLiquidity, WAE_ABC, PAIR_BURN, ABC),
          ...removeLiquidity.raw.log,
        ]),
      );

      expect(await trade(removeLiquidity)).toMatchObject({
        reserve0: '3236906156230969387263',
        reserve1: '3377524193269355465624',
        pair_mint_info: { amount0: '4414325263621543684' },
      });
    });
  });

  describe('nothing is recorded', () => {
    beforeEach(() => addTokens(WAE, RPT));

    it.each([
      ['a call to another contract', { ...swap, contract_id: 'ct_other' }],
      ['another router function', { ...swap, function: 'permit_allowance' }],
      [
        'a call in which its pair emitted nothing',
        withLog(
          swap,
          swap.raw.log.filter((e) => e.address !== WAE_RPT),
        ),
      ],
    ])('for %s, which is skipped', async (_label, tx) => {
      expect(await processTx(tx)).toBeNull();
      expect(await tradeCount()).toBe(0);
    });

    it('for a reverted call, whose pair may not exist', async () => {
      pairService.getFactoryPairAddress.mockResolvedValue(null);

      expect(await processTx(withLog(swap, []))).toBeNull();
      expect(await tradeCount()).toBe(0);
      expect(pairService.getFactoryPairAddress).not.toHaveBeenCalled();
    });

    // Throwing parks the transaction for a retry.
    it('when the factory does not know the pair yet', async () => {
      pairService.getFactoryPairAddress.mockResolvedValue(null);

      await expect(processTx(swap)).rejects.toThrow('Factory has no pair');
      expect(await tradeCount()).toBe(0);
    });

    it('when the node cannot be reached', async () => {
      pairService.getFactoryPairAddress.mockRejectedValue(
        new Error('socket hang up'),
      );

      await expect(processTx(swap)).rejects.toThrow('socket hang up');
    });

    it('when the trade cannot be saved, not even its new pair', async () => {
      await expect(
        processTx({ ...swap, block_height: 'not a height' }),
      ).rejects.toThrow();
      expect(await ds.getRepository(Pair).count()).toBe(0);
    });
  });

  describe('a first trade', () => {
    const respond = (body: unknown, status = 200) =>
      fetchMock.mockImplementation(
        async () => new Response(JSON.stringify(body), { status }),
      );
    const storedToken = (address: string) =>
      ds.getRepository(DexToken).findOneBy({ address });

    it('creates the pair in its own token order and has its reserves read', async () => {
      await addTokens(WAE, RPT);

      await processTx(swap);

      expect(
        await ds
          .getRepository(Pair)
          .findOne({ where: {}, relations: { token0: true, token1: true } }),
      ).toMatchObject({
        address: WAE_RPT,
        token0: { address: RPT, pairs_count: 1 },
        token1: { address: WAE, pairs_count: 1 },
        created_at: new Date(Number(swap.micro_time)),
      });
      expect(pairService.pullPairData).toHaveBeenCalledWith(
        expect.objectContaining({ address: WAE_RPT }),
      );
    });

    it('counts all the pairs of a token', async () => {
      await addTokens(WAE, RPT, ABC);

      await processTx(swap);
      await processTx(removeLiquidity);

      expect((await storedToken(WAE)).pairs_count).toBe(2);
      expect((await storedToken(ABC)).pairs_count).toBe(1);
    });

    it('stores an unknown token as the middleware describes it', async () => {
      await addTokens(WAE);
      respond({ name: 'Six Decimals', symbol: 'SIX', decimals: 6 });

      await processTx(swap);

      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        `${ACTIVE_NETWORK.middlewareUrl}/v3/aex9/${RPT}`,
      ]);
      expect(await storedToken(RPT)).toMatchObject({
        name: 'Six Decimals',
        symbol: 'SIX',
        decimals: 6,
      });
    });

    it('drops characters Postgres would reject from the token name', async () => {
      await addTokens(WAE);
      respond({ name: 'Evil\u0000Token', symbol: '\u0000', decimals: 18 });

      await processTx(swap);

      expect(await storedToken(RPT)).toMatchObject({
        name: 'EvilToken',
        symbol: 'UNK',
      });
    });

    it('stores a placeholder for a token the middleware does not know', async () => {
      await addTokens(WAE);
      respond({ error: 'not found' }, 404);

      await processTx(swap);

      expect(await storedToken(RPT)).toMatchObject({
        name: 'Unknown',
        symbol: 'UNK',
        decimals: 18,
      });
      expect(await tradeCount()).toBe(1);
    });

    it.each([
      ['answers 502', () => respond({}, 502)],
      [
        'is unreachable',
        () => fetchMock.mockRejectedValue(new TypeError('fetch failed')),
      ],
    ])(
      'waits for a retry when the middleware %s, since nothing repairs a placeholder',
      async (_label, breakMiddleware) => {
        await addTokens(WAE);
        breakMiddleware();

        await expect(processTx(swap)).rejects.toThrow();
        expect(await storedToken(RPT)).toBeNull();
        expect(await tradeCount()).toBe(0);
      },
    );
  });

  describe('removeByTxHashes, after a reorg', () => {
    const totalVolume = async (token_address: string) => {
      const { total_volume } = await ds
        .getRepository(DexTokenSummary)
        .findOneByOrFail({ token_address });
      return Number(total_volume.ae);
    };

    beforeEach(async () => {
      await addTokens(WAE, RPT, ABC);
      await processTx(swap);
      await processTx({ ...swap, hash: 'th_kept' });
      for (const token of [WAE, RPT]) {
        await summaries.createOrUpdateSummary(token);
      }
    });

    it('removes the trades and takes them out of both tokens volume', async () => {
      expect(await totalVolume(RPT)).toBe(0.02);

      expect(await service.removeByTxHashes([swap.hash, 'th_unknown'])).toBe(1);

      expect(await trade(swap)).toBeNull();
      expect(await trade({ hash: 'th_kept' })).not.toBeNull();
      expect(await totalVolume(RPT)).toBe(0.01);
      expect(await totalVolume(WAE)).toBe(0.01);
    });

    it('still updates the other token when one summary fails', async () => {
      const summarize = summaries.createOrUpdateSummary.bind(summaries);
      jest
        .spyOn(summaries, 'createOrUpdateSummary')
        .mockImplementation(async (address) => {
          if (address === RPT) throw new Error('statement timeout');
          return summarize(address);
        });

      expect(await service.removeByTxHashes([swap.hash])).toBe(1);

      expect(await totalVolume(WAE)).toBe(0.01);
    });

    it.each([
      ['no hashes', []],
      ['hashes that were never trades', ['th_unknown']],
    ])('recomputes nothing given %s', async (_label, hashes) => {
      const summarize = jest.spyOn(summaries, 'createOrUpdateSummary');

      expect(await service.removeByTxHashes(hashes)).toBe(0);

      expect(await tradeCount()).toBe(2);
      expect(summarize).not.toHaveBeenCalled();
    });
  });
});
