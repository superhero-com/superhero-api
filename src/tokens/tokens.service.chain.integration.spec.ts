import 'dotenv/config';
import { Contract, encode, Encoding } from '@aeternity/aepp-sdk';
import { Logger } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import { DataSource } from 'typeorm';
import { CommunityFactoryService } from '@/ae/community-factory.service';
import { ACTIVE_NETWORK, BCL_FACTORY } from '@/configs';
import { skipPauses, stopClock } from '@/test/harness/clock';
import {
  createIsolatedDatabase,
  IsolatedDb,
  refuseWrites,
} from '@/test/harness/db';
import { FakeQueue } from '@/test/harness/fake-queue';
import { createFakeTokenChain } from '@/test/harness/fake-token-chain';
import { TokenPerformance } from './entities/token-performance.entity';
import { TokenRank } from './entities/token-rank.entity';
import { TokenRefreshMark } from './entities/token-refresh-mark.entity';
import { Token } from './entities/token.entity';
import { TokenRefreshStateService } from './services/token-refresh-state.service';
import { TokensService } from './tokens.service';

const d = process.env.DB_HOST ? describe : describe.skip;

const contract = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.ContractAddress);
const FACTORY = contract(1);
const SALE = contract(2);
const OTHER_SALE = contract(3);
const NOON = new Date('2026-12-22T12:00:00Z');
const AE = 10n ** 18n;

d('TokensService on chain data (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let chain: ReturnType<typeof createFakeTokenChain>;
  let pulls: FakeQueue;
  let announced: jest.Mock;
  let service: TokensService;

  const token = (sale: string) =>
    ds.getRepository(Token).findOneBy({ sale_address: sale });
  const names = async () =>
    (await ds.getRepository(Token).find({ order: { name: 'ASC' } })).map(
      ({ name }) => name,
    );
  const marked = async () =>
    (await ds.getRepository(TokenRefreshMark).find()).map(
      ({ sale_address }) => sale_address,
    );
  const elapse = (ms: number) => jest.setSystemTime(Date.now() + ms);

  const newService = () =>
    new TokensService(
      ds.getRepository(Token),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { sdk: chain.sdk } as any,
      { handleTokenUpdated: announced } as any,
      { getPriceData: async (ae: BigNumber) => ({ ae }) } as any,
      new CommunityFactoryService({} as any),
      pulls as any,
      {} as any,
      new TokenRefreshStateService(
        ds.getRepository(TokenRefreshMark),
        {} as any,
        {} as any,
      ),
    );

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      migrations: [],
      entities: [Token, TokenPerformance, TokenRank, TokenRefreshMark],
    });
    ds = db.dataSource;
    await ds.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    stopClock(NOON);
    await ds.query('TRUNCATE token, token_refresh_mark CASCADE');
    chain = createFakeTokenChain(FACTORY);
    jest
      .spyOn(Contract, 'initialize')
      .mockImplementation(chain.initialize as any);
    jest.spyOn(globalThis, 'fetch').mockImplementation(chain.fetch);
    jest.replaceProperty(BCL_FACTORY, ACTIVE_NETWORK.networkId, {
      address: FACTORY,
      collections: { WORDS: {}, CHINESE: {} },
    } as any);
    pulls = new FakeQueue();
    announced = jest.fn();
    service = newService();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe.each<[string, (address: string) => Promise<Token | null>]>([
    ['getToken', (address) => service.getToken(address)],
    ['lookupToken', (address) => service.lookupToken(address)],
  ])('%s, for a sale the database does not have', (_label, find) => {
    it('stores the token with its create call and its live state', async () => {
      chain.addSale(SALE, {
        name: 'WORD',
        aex9: 'ct_aex9',
        dao: 'ct_dao',
        creator: 'ak_creator',
        owner: 'ak_owner',
        beneficiary: 'ak_dao',
        curve: 'ct_curve',
        createHash: 'th_create',
        createdAt: 1_793_759_698_409,
        supply: 3n * AE,
        price: 2n * AE,
        sellReturn: AE,
      });
      chain.balances = { ak_dao: '7' };

      const found = await find(SALE);

      expect(found).toMatchObject({
        sale_address: SALE,
        address: 'ct_aex9',
        name: 'WORD',
        symbol: 'WORD',
        collection: 'WORDS',
        factory_address: FACTORY,
        dao_address: 'ct_dao',
        creator_address: 'ak_creator',
        owner_address: 'ak_owner',
        beneficiary_address: 'ak_dao',
        bonding_curve_address: 'ct_curve',
        create_tx_hash: 'th_create',
        created_at: new Date(1_793_759_698_409),
      });
      const stored = await token(SALE);
      expect({
        price: stored.price.toFixed(),
        sell_price: stored.sell_price.toFixed(),
        total_supply: stored.total_supply.toFixed(),
        market_cap: stored.market_cap.toFixed(),
        dao_balance: stored.dao_balance.toFixed(),
      }).toEqual({
        price: '2',
        sell_price: '1',
        total_supply: (3n * AE).toString(),
        market_cap: (6n * AE).toString(),
        dao_balance: '7',
      });
      expect(announced).toHaveBeenCalledWith({
        sale_address: SALE,
        data: expect.objectContaining({ name: 'WORD' }),
      });
    });

    // Creating it does not read its holders; the daily refresh does.
    it('leaves the token marked for a full read', async () => {
      chain.addSale(SALE);

      await find(SALE);

      expect(await marked()).toEqual([SALE]);
    });

    it('stores the token even if it cannot be marked', async () => {
      chain.addSale(SALE, { name: 'WORD' });
      const allowWrites = await refuseWrites(ds, 'token_refresh_mark');
      try {
        await expect(find(SALE)).resolves.toMatchObject({ name: 'WORD' });
      } finally {
        await allowWrites();
      }

      expect(await token(SALE)).toMatchObject({ factory_address: FACTORY });
    });

    it('replaces a token of the same name in the same collection only', async () => {
      const row = (id: number, collection: string | null) => ({
        sale_address: contract(id),
        name: 'WORD',
        symbol: 'WORD',
        collection,
      });
      await ds
        .getRepository(Token)
        .insert([row(10, 'WORDS'), row(11, 'CHINESE'), row(12, null)]);
      chain.addSale(SALE, { name: 'WORD' });

      await find(SALE);

      const left = await ds.getRepository(Token).find();
      expect(left.map(({ sale_address }) => sale_address).sort()).toEqual(
        [SALE, contract(11)].sort(),
      );
    });

    it.each<[string, Record<string, unknown>]>([
      ['on another factory', { contract_id: contract(9) }],
      ['by another factory call', { function: 'create_collection' }],
      ['by a call that failed', { return_type: 'revert' }],
      [
        'by the call that created another sale',
        { return: { value: [{ value: 'ct_dao' }, { value: OTHER_SALE }] } },
      ],
    ])('ignores a sale created %s', async (_case, createTx) => {
      await ds
        .getRepository(Token)
        .insert({ sale_address: OTHER_SALE, name: 'WORD', symbol: 'WORD' });
      chain.addSale(SALE, { name: 'WORD', createTx });

      expect(await find(SALE)).toBeNull();

      expect(await token(SALE)).toBeNull();
      expect(await token(OTHER_SALE)).not.toBeNull();
      expect(await marked()).toEqual([]);
    });

    // Anyone can deploy a contract with the sale interface and a real name.
    it('ignores a sale deployed without the factory', async () => {
      await ds
        .getRepository(Token)
        .insert({ sale_address: OTHER_SALE, name: 'WORD', symbol: 'WORD' });
      chain.addSale(SALE, { name: 'WORD' });
      chain.otherContracts = { [SALE]: 'th_deploy' };

      expect(await find(SALE)).toBeNull();

      expect(await token(SALE)).toBeNull();
      expect(await token(OTHER_SALE)).not.toBeNull();
    });
  });

  describe('getToken, right after a sale was created', () => {
    it('waits until the middleware has indexed it', async () => {
      chain.addSale(SALE, { name: 'WORD' });
      chain.outages = [404, 404];
      const pauses = skipPauses();

      await expect(service.getToken(SALE)).resolves.toMatchObject({
        name: 'WORD',
        factory_address: FACTORY,
      });

      expect(pauses).toEqual([5_000, 5_000]);
    });

    it('fails after three tries, storing nothing', async () => {
      chain.addSale(SALE);
      chain.contractsIndexed = false;
      const pauses = skipPauses();

      await expect(service.getToken(SALE)).rejects.toThrow(
        'failed to load the create transaction',
      );

      expect(pauses).toEqual([5_000, 5_000]);
      expect(await names()).toEqual([]);
      expect(await marked()).toEqual([]);
    });

    it('fails while the middleware is down, storing nothing', async () => {
      chain.addSale(SALE);
      chain.outages = Array(20).fill(502);
      skipPauses();

      await expect(service.getToken(SALE)).rejects.toThrow('status 502');

      expect(await names()).toEqual([]);
    });

    it('retries a contract the node does not have yet', async () => {
      chain.addSale(SALE, { name: 'WORD' });
      chain.fail('load', new Error('Contract not found'), 2);
      const pauses = skipPauses();

      await expect(service.getToken(SALE)).resolves.toMatchObject({
        name: 'WORD',
      });

      expect(pauses).toEqual([750, 1_500]);
    });

    it.each([
      ['is not on the node', new Error('Contract not found'), 4],
      ['is not a sale', new Error('Trying to call undefined function'), 1],
    ])('gives up on a contract that %s', async (_case, error, loads) => {
      chain.addSale(SALE);
      chain.fail('load', error);
      skipPauses();

      expect(await service.getToken(SALE)).toBeNull();

      expect(chain.reads).toHaveLength(loads);
      expect(await names()).toEqual([]);
    });
  });

  // Every caller is an HTTP request, so an unknown address has to be cheap.
  describe('lookupToken', () => {
    it('answers for a stored token without asking anyone', async () => {
      await ds.getRepository(Token).insert({
        sale_address: SALE,
        address: 'ct_aex9',
        name: 'ПРИВЕТ',
        symbol: 'HELLO',
      });

      for (const key of [SALE, 'ct_aex9', 'привет', 'hello']) {
        expect(await service.lookupToken(key)).toMatchObject({
          sale_address: SALE,
        });
      }

      expect([...chain.requests, ...chain.reads]).toEqual([]);
    });

    it('answers for an unknown address after one request', async () => {
      const pauses = skipPauses();

      expect(await service.lookupToken(SALE)).toBeNull();

      expect(chain.requests).toHaveLength(1);
      expect(chain.reads).toEqual([]);
      expect(pauses).toEqual([]);
    });

    it('does not look for a malformed address', async () => {
      expect(await service.lookupToken(`${SALE.slice(0, -1)}7`)).toBeNull();

      expect([...chain.requests, ...chain.reads]).toEqual([]);
    });

    it.each(['contractsIndexed', 'txsIndexed'] as const)(
      'finds a new sale as soon as %s',
      async (indexed) => {
        chain.addSale(SALE, { name: 'WORD' });
        chain[indexed] = false;
        expect(await service.lookupToken(SALE)).toBeNull();

        chain[indexed] = true;

        expect(await service.lookupToken(SALE)).toMatchObject({
          name: 'WORD',
        });
      },
    );

    it('remembers for an hour that a contract is not a sale', async () => {
      chain.otherContracts = { [SALE]: 'th_deploy' };
      await service.lookupToken(SALE);
      const { length } = chain.requests;

      elapse(60 * 60_000 - 1);
      expect(await service.lookupToken(SALE)).toBeNull();
      expect(chain.requests).toHaveLength(length);

      elapse(1);
      expect(await service.lookupToken(SALE)).toBeNull();
      expect(chain.requests).toHaveLength(2 * length);
    });

    it('takes the slower way of the indexer when the middleware fails', async () => {
      chain.addSale(SALE, { name: 'WORD' });
      chain.outages = [502];

      expect(await service.lookupToken(SALE)).toMatchObject({ name: 'WORD' });
    });

    it('waits three seconds for a middleware that hangs', async () => {
      chain.addSale(SALE, { name: 'WORD' });
      chain.outages = ['hang'];
      const { timeout } = AbortSignal;
      const deadlines = jest
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => timeout.call(AbortSignal, ms / 100));

      expect(await service.lookupToken(SALE)).toMatchObject({ name: 'WORD' });

      expect(deadlines.mock.calls).toEqual([[3_000]]);
    });
  });

  describe('a name the database does not have', () => {
    const listings = () =>
      chain.requests.map((url) => new URLSearchParams(url.split('?')[1]));
    const limits = () => listings().map((params) => params.get('limit'));

    it('is looked up in the latest calls to the factory', async () => {
      chain.addSale(OTHER_SALE, { name: 'OTHER' });
      chain.addSale(SALE, { name: 'WORD', creator: 'ak_creator' });

      expect(await service.lookupToken('WORD')).toMatchObject({
        sale_address: SALE,
        creator_address: 'ak_creator',
      });

      expect(await names()).toEqual(['WORD']);
      expect(pulls.waiting).toEqual([{ saleAddress: SALE }]);
    });

    it('costs one request in ten seconds, however many are asked for', async () => {
      chain.addSale(SALE);
      jest.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return chain.fetch(...args);
      });
      await Promise.all(['A', 'B'].map((name) => service.lookupToken(name)));
      elapse(9_999);

      expect(await service.lookupToken('C')).toBeNull();

      expect(limits()).toEqual(['100']);
    });

    it('then costs a request for the newest call only, until there is one', async () => {
      chain.addSale(OTHER_SALE);
      await service.lookupToken('WORD');
      elapse(10_000);
      expect(await service.lookupToken('WORD')).toBeNull();
      expect(limits()).toEqual(['100', '1']);

      chain.addSale(SALE, { name: 'WORD' });
      elapse(10_000);

      expect(await service.lookupToken('WORD')).toMatchObject({
        sale_address: SALE,
      });
      expect(limits()).toEqual(['100', '1', '1', '100']);
    });

    it('is looked up again after the middleware failed', async () => {
      chain.addSale(SALE, { name: 'WORD' });
      chain.outages = [404];

      expect(await service.lookupToken('WORD')).toBeNull();
      expect(await service.lookupToken('WORD')).toMatchObject({
        sale_address: SALE,
      });
    });
  });

  describe('createTokenFromRawTransaction', () => {
    const create = (fields: Parameters<typeof chain.addSale>[1] = {}) =>
      service.createTokenFromRawTransaction(
        chain.createCall(chain.addSale(SALE, { name: 'WORD', ...fields })),
      );

    it('pulls a new token before the ones it already knows', async () => {
      await service.createTokenFromRawTransaction(
        chain.createCall(chain.addSale(OTHER_SALE, { name: 'OTHER' })),
      );

      await create();

      expect(pulls.waiting).toEqual([
        { saleAddress: SALE },
        { saleAddress: OTHER_SALE },
      ]);

      pulls.jobs = [pulls.jobs[1]];
      await create();
      expect(pulls.waiting).toEqual([
        { saleAddress: OTHER_SALE },
        { saleAddress: SALE },
      ]);
    });

    it('can pull a token again after a pull failed', async () => {
      await create();
      pulls.failAll();

      await create();

      expect(pulls.waiting).toEqual([{ saleAddress: SALE }]);
    });

    // The pull clears only the marks it has seen.
    it('marks a token it wrote before its pull can start', async () => {
      const markedAtPull: string[][] = [];
      pulls.onAdd = async () => markedAtPull.push(await marked());

      await create();
      await ds.query('TRUNCATE token_refresh_mark');
      // Its row already holds all this call says.
      await create();
      await create({ createdAt: 1_793_759_700_000 });

      expect(markedAtPull).toEqual([[SALE], [], [SALE]]);
      expect(await token(SALE)).toMatchObject({
        created_at: new Date(1_793_759_700_000),
      });
    });

    it('still pulls a token it could not mark', async () => {
      const allowWrites = await refuseWrites(ds, 'token_refresh_mark');
      try {
        await create();
      } finally {
        await allowWrites();
      }

      expect(pulls.waiting).toEqual([{ saleAddress: SALE }]);
    });

    it('also reads a camel-cased transaction', async () => {
      const { hash, micro_time, tx } = chain.createCall(
        chain.addSale(SALE, { name: 'WORD', creator: 'ak_creator' }),
      );
      const { contract_id, caller_id, ...rest } = tx;

      await service.createTokenFromRawTransaction({
        hash,
        microTime: micro_time,
        tx: { ...rest, contractId: contract_id, callerId: caller_id },
      });

      expect(await token(SALE)).toMatchObject({
        name: 'WORD',
        creator_address: 'ak_creator',
        created_at: new Date(micro_time),
      });
    });

    it.each<[string, Partial<ReturnType<typeof chain.addSale>>]>([
      ['a contract that is not the factory', { factory: contract(9) }],
      ['no contract', { createTx: { contract_id: undefined } }],
      ['another factory call', { createTx: { function: 'create_collection' } }],
      ['a call that failed', { createTx: { return_type: 'revert' } }],
      ['a call without a sale', { createTx: { return: { value: [] } } }],
      ['an unsupported collection', { collection: 'EMOJI' }],
    ])('takes nothing from %s', async (_case, fields) => {
      await ds
        .getRepository(Token)
        .insert({ sale_address: OTHER_SALE, name: 'WORD', symbol: 'WORD' });

      expect(await create(fields)).toBeNull();

      expect(await token(OTHER_SALE)).not.toBeNull();
      expect(await names()).toEqual(['WORD']);
      expect(pulls.waiting).toEqual([]);
    });
  });

  it('asks the refresh job to compare only when told to', async () => {
    await service.queueTokenInfoPull(SALE, { shadowCompare: true });
    await service.queueTokenInfoPull(OTHER_SALE);

    expect(pulls.waiting).toEqual([
      { saleAddress: SALE, shadowCompare: true },
      { saleAddress: OTHER_SALE },
    ]);
  });

  describe('the live state', () => {
    beforeEach(async () => {
      chain.addSale(SALE, {
        name: 'WORD',
        aex9: 'ct_aex9',
        beneficiary: 'ak_dao',
        supply: 3n * AE,
        price: 2n * AE,
        sellReturn: AE,
      });
      chain.balances = { ak_dao: '7' };
      await ds
        .getRepository(Token)
        .insert({ sale_address: SALE, name: 'WORD', symbol: 'WORD' });
    });

    it('is stored and announced', async () => {
      const read = await service.syncTokenPrice(await token(SALE));

      expect(read).toMatchObject({ failedReads: [] });
      expect(await token(SALE)).toMatchObject({
        price: new BigNumber(2),
        sell_price: new BigNumber(1),
        dao_balance: new BigNumber(7),
        address: 'ct_aex9',
      });
      expect(announced).toHaveBeenCalledTimes(1);
      expect(announced).toHaveBeenCalledWith({
        sale_address: SALE,
        data: read.data,
      });
      expect(await marked()).toEqual([]);
    });

    it('is not announced when it could not be stored', async () => {
      const allowWrites = await refuseWrites(ds, 'token');
      try {
        expect(await service.syncTokenPrice(await token(SALE))).toBeUndefined();
      } finally {
        await allowWrites();
      }

      expect(announced).not.toHaveBeenCalled();
    });

    it('follows the owner and beneficiary, but reads the token contract once', async () => {
      await service.getTokeLivePrice(await token(SALE));
      chain.reads = [];
      Object.assign(chain.sales[0], {
        owner: 'ak_new_owner',
        beneficiary: 'ak_new_dao',
        price: 5n * AE,
      });

      const refreshed = await service.getTokeLivePrice(await token(SALE));

      expect(refreshed).toMatchObject({
        name: 'WORD',
        address: 'ct_aex9',
        owner_address: 'ak_new_owner',
        beneficiary_address: 'ak_new_dao',
        price: new BigNumber(5),
      });
      expect(chain.reads.filter((read) => /load|meta/.test(read))).toEqual([]);
    });

    it.each([
      ['total_supply', 'total_supply', { market_cap: '0' }],
      ['price', 'price', { price: '0', market_cap: '0' }],
      ['sell_return', 'sell_price', { sell_price: '0' }],
      ['get_state', 'meta_info', { dao_balance: '0' }],
    ])(
      'reports a failed %s, whose zeros the daily refresh must replace',
      async (call, failedRead, zeros) => {
        chain.fail(call, new Error('node down'));

        const { data, failedReads } = await service.readTokenLiveState(
          await token(SALE),
        );

        expect(failedReads).toEqual([failedRead]);
        for (const [field, value] of Object.entries(zeros)) {
          expect(data[field].toFixed()).toBe(value);
        }
        expect(await marked()).toEqual([SALE]);
      },
    );

    it('is returned even if the token cannot be marked', async () => {
      chain.fail('price', new Error('node down'));
      const allowWrites = await refuseWrites(ds, 'token_refresh_mark');
      try {
        await expect(
          service.readTokenLiveState(await token(SALE)),
        ).resolves.toMatchObject({ failedReads: ['price'] });
      } finally {
        await allowWrites();
      }
    });

    it('is empty for a contract that cannot be loaded', async () => {
      chain.fail('load', new Error('node down'));

      await expect(
        service.readTokenLiveState(await token(SALE)),
      ).resolves.toEqual({ data: {}, failedReads: ['contract'] });

      expect(await marked()).toEqual([]);
    });

    it('gives a token stored without one its AEX9 address', async () => {
      expect(await service.getTokenAex9Address(await token(SALE))).toBe(
        'ct_aex9',
      );

      expect(await token(SALE)).toMatchObject({ address: 'ct_aex9' });
    });

    it('keeps the 200 contracts used last', async () => {
      const load = async (id: number) => {
        const sale = `ct_${id}`;
        elapse(1);
        if (!chain.sales.some((known) => known.sale === sale)) {
          chain.addSale(sale);
        }
        chain.reads = [];
        await service.getTokenContractsBySaleAddress(sale as any);
        return chain.reads.length > 0;
      };
      for (let id = 1; id <= 200; id++) await load(id);
      expect(await load(1)).toBe(false);

      expect(await load(201)).toBe(true);

      expect(await load(1)).toBe(false);
      expect(await load(2)).toBe(true);
    });
  });
});
