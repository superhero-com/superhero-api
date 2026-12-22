import 'dotenv/config';
import { BCL_FACTORY } from '@/configs/contracts';
import { NETWORK_ID_MAINNET } from '@/configs/network';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { Token } from '@/tokens/entities/token.entity';
import { TokenService } from './token.service';

/**
 * Token rows are born here, from the factory's create_community calls, and a
 * name clash deletes the older row. Runs against the mainnet factory config,
 * whose collections share only the "-" character.
 */
const d = process.env.DB_HOST ? describe : describe.skip;

const FACTORY = BCL_FACTORY[NETWORK_ID_MAINNET];
const [WORDS, CHINESE] = Object.keys(FACTORY.collections).filter((id) =>
  /^(WORDS|CHINESE)-/.test(id),
);
const CREATED_AT = 1_767_225_600_000;

function createTx({
  hash = 'th_create',
  collection = WORDS,
  name = 'HELLO',
  sale = 'ct_saleHello',
  dao = 'ct_daoHello',
  creator = 'ak_creator',
  returnType = 'ok',
  returned,
}: {
  hash?: string;
  collection?: string;
  name?: string;
  sale?: string;
  dao?: string;
  creator?: string;
  returnType?: string;
  returned?: unknown[];
} = {}): Tx {
  return {
    hash,
    type: 'ContractCallTx',
    function: 'create_community',
    contract_id: FACTORY.address,
    caller_id: creator,
    block_height: 1_200_000,
    micro_time: String(CREATED_AT),
    raw: {
      return_type: returnType,
      arguments: [
        { type: 'string', value: collection },
        { type: 'string', value: name },
      ],
      return: {
        type: 'tuple',
        value: (returned ?? [dao, sale]).map((value) => ({ value })),
      },
    },
  } as unknown as Tx;
}

d('BCL TokenService.createTokenFromRawTransaction (integration)', () => {
  let db: IsolatedDb;
  let service: TokenService;

  const rows = () =>
    db.dataSource.getRepository(Token).find({ order: { sale_address: 'ASC' } });

  beforeAll(async () => {
    db = await createIsolatedDatabase({ migrations: [], entities: [Token] });
    await db.dataSource.synchronize();
    service = new TokenService(
      db.dataSource.getRepository(Token),
      {} as any,
      { getCurrentFactory: async () => FACTORY } as any,
      {} as any,
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    jest.restoreAllMocks();
    await db.dataSource.query('TRUNCATE token');
  });

  it('stores what the create call says about the new token', async () => {
    const token = await service.createTokenFromRawTransaction(createTx());

    expect(token).toMatchObject({
      sale_address: 'ct_saleHello',
      dao_address: 'ct_daoHello',
      factory_address: FACTORY.address,
      collection: WORDS,
      creator_address: 'ak_creator',
      name: 'HELLO',
      symbol: 'HELLO',
      create_tx_hash: 'th_create',
      created_at: new Date(CREATED_AT),
      holders_count: 0,
      address: null,
    });
    expect(token.total_supply.isZero()).toBe(true);
    expect(await rows()).toHaveLength(1);
  });

  it('keeps what later syncs filled in when the create call is replayed', async () => {
    await service.createTokenFromRawTransaction(createTx());
    await db.dataSource
      .getRepository(Token)
      .update('ct_saleHello', { address: 'ct_aex9Hello', holders_count: 7 });

    const replayed = await service.createTokenFromRawTransaction(createTx());

    expect(replayed).toMatchObject({
      sale_address: 'ct_saleHello',
      address: 'ct_aex9Hello',
      holders_count: 7,
    });
    expect(await rows()).toHaveLength(1);
  });

  it('settles two concurrent first sightings of one create call on a single row', async () => {
    // Both passes must miss the row before either writes it.
    const lookup = (service as any).findByNameOrSymbol;
    let looked = 0;
    let release: (overlapped: boolean) => void;
    const overlap = new Promise<boolean>((resolve) => (release = resolve));
    const timer = setTimeout(() => release(false), 3000);
    jest
      .spyOn(service as any, 'findByNameOrSymbol')
      .mockImplementation(async function (this: TokenService, ...args) {
        const found = await lookup.apply(this, args);
        if (++looked === 2) release(true);
        await overlap;
        return found;
      });

    const results = await Promise.all([
      service.createTokenFromRawTransaction(createTx()),
      service.createTokenFromRawTransaction(createTx()),
    ]);
    clearTimeout(timer);

    expect(await overlap).toBe(true);
    expect(results.map((token) => token?.sale_address)).toEqual([
      'ct_saleHello',
      'ct_saleHello',
    ]);
    expect(await rows()).toHaveLength(1);
  });

  it('replaces a token whose name the same collection hands to a new sale', async () => {
    // Names are unique within a collection, so an older sale under the same
    // name can only come from a create call a reorg dropped.
    await service.createTokenFromRawTransaction(
      createTx({ hash: 'th_forked', sale: 'ct_saleForked' }),
    );

    await service.createTokenFromRawTransaction(createTx());

    expect((await rows()).map((token) => token.sale_address)).toEqual([
      'ct_saleHello',
    ]);
  });

  it('keeps a token when another collection creates one with the same name', async () => {
    // "-" is the one character every mainnet collection allows.
    await service.createTokenFromRawTransaction(
      createTx({ collection: WORDS, name: '-', sale: 'ct_saleDashWords' }),
    );

    await service.createTokenFromRawTransaction(
      createTx({
        hash: 'th_dash_chinese',
        collection: CHINESE,
        name: '-',
        sale: 'ct_saleDashChinese',
      }),
    );

    expect(
      (await rows()).map(({ sale_address, collection }) => ({
        sale_address,
        collection,
      })),
    ).toEqual([
      { sale_address: 'ct_saleDashChinese', collection: CHINESE },
      { sale_address: 'ct_saleDashWords', collection: WORDS },
    ]);
  });

  it.each([
    ['an unsupported collection', { collection: 'EMOJI-ak_unknown' }],
    ['a reverted call', { returnType: 'revert' }],
    ['a call that returned no sale', { returned: ['ct_daoOnly'] }],
  ])('creates nothing for %s', async (_label, overrides) => {
    await expect(
      service.createTokenFromRawTransaction(createTx(overrides)),
    ).resolves.toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('creates nothing and deletes nothing for a call to another entrypoint', async () => {
    await service.createTokenFromRawTransaction(createTx());
    const other = createTx({ sale: 'ct_other' });
    other.function = 'buy';

    await expect(
      service.createTokenFromRawTransaction(other),
    ).resolves.toBeNull();
    expect((await rows()).map((token) => token.sale_address)).toEqual([
      'ct_saleHello',
    ]);
  });

  describe('findByAddress', () => {
    beforeEach(async () => {
      await service.createTokenFromRawTransaction(createTx());
      await db.dataSource
        .getRepository(Token)
        .update('ct_saleHello', { address: 'ct_aex9Hello' });
    });

    it.each([
      ['sale address', 'ct_saleHello'],
      ['token contract address', 'ct_aex9Hello'],
      ['name', 'HELLO'],
    ])('finds the token by its %s', async (_label, key) => {
      await expect(service.findByAddress(key)).resolves.toMatchObject({
        sale_address: 'ct_saleHello',
      });
    });

    it('finds nothing for an unknown key', async () => {
      await expect(service.findByAddress('ct_unknown')).resolves.toBeNull();
    });
  });
});
