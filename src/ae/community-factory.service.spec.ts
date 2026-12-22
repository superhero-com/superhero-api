import { Encoded } from '@aeternity/aepp-sdk';
import { initCommunityFactory } from 'bctsl-sdk';
import { ACTIVE_NETWORK, BCL_FACTORY } from '@/configs';
import { ICommunityFactorySchema } from '@/utils/types';
import { CommunityFactoryService } from './community-factory.service';

// Every factory read goes through this one call to the chain.
jest.mock('bctsl-sdk', () => ({ initCommunityFactory: jest.fn() }));
const loadFromChain = jest.mocked(initCommunityFactory) as jest.Mock;

const FACTORY = 'ct_factory' as Encoded.ContractAddress;
const COLLECTION = 'CHINESE-ak_deployer';

const chainFactory = (getState: () => Promise<unknown> = jest.fn()) => ({
  contract: { get_state: getState },
});

const registry = (entries: [string, unknown][]) => ({
  decodedResult: { collection_registry: new Map(entries) },
});

const chineseCollection = [
  COLLECTION,
  {
    allowed_name_length: 20n,
    allowed_name_chars: [
      { SingleChar: [45n] },
      { CharRangeFromTo: [19968n, 40959n] },
    ],
  },
] as [string, unknown];

describe('CommunityFactoryService', () => {
  const sdk = {};
  let service: CommunityFactoryService;

  const configureFactory = (collections: object) =>
    jest.replaceProperty(BCL_FACTORY, ACTIVE_NETWORK.networkId, {
      address: FACTORY,
      collections,
    } as ICommunityFactorySchema);

  beforeEach(() => {
    loadFromChain.mockReset();
    service = new CommunityFactoryService({ sdk } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('loadFactory', () => {
    it('loads each factory from the chain once', async () => {
      const first = chainFactory();
      const second = chainFactory();
      loadFromChain.mockImplementation(async (_, address) =>
        address === 'ct_first' ? first : second,
      );

      for (let call = 0; call < 2; call++) {
        await expect(service.loadFactory('ct_first')).resolves.toBe(first);
        await expect(service.loadFactory('ct_second')).resolves.toBe(second);
      }

      expect(loadFromChain.mock.calls).toEqual([
        [sdk, 'ct_first'],
        [sdk, 'ct_second'],
      ]);
    });

    it("falls back to the network's own factory when no address is given", async () => {
      loadFromChain.mockResolvedValue(chainFactory());

      await service.loadFactory(undefined);

      expect(loadFromChain).toHaveBeenCalledWith(
        sdk,
        BCL_FACTORY[ACTIVE_NETWORK.networkId].address,
      );
    });

    it('shares one load, or its failure, between concurrent callers', async () => {
      const factory = chainFactory();
      loadFromChain
        .mockRejectedValueOnce(new Error('chain down'))
        .mockResolvedValueOnce(factory);
      const loadTwice = () =>
        Promise.allSettled([
          service.loadFactory(FACTORY),
          service.loadFactory(FACTORY),
        ]);

      expect((await loadTwice()).map(({ status }) => status)).toEqual([
        'rejected',
        'rejected',
      ]);
      expect(loadFromChain).toHaveBeenCalledTimes(1);

      // A remembered failure would break every caller until a restart.
      expect(await loadTwice()).toEqual([
        { status: 'fulfilled', value: factory },
        { status: 'fulfilled', value: factory },
      ]);
      expect(loadFromChain).toHaveBeenCalledTimes(2);
    });
  });

  describe('getCurrentFactory', () => {
    it('serves preconfigured collections without reading the chain', async () => {
      const collections = { [COLLECTION]: { id: COLLECTION } };
      configureFactory(collections);

      await expect(service.getCurrentFactory()).resolves.toMatchObject({
        address: FACTORY,
        collections,
      });
      expect(loadFromChain).not.toHaveBeenCalled();
    });

    it('describes the collections registered on the chain, read once', async () => {
      configureFactory({});
      const getState = jest
        .fn()
        .mockResolvedValue(registry([chineseCollection]));
      loadFromChain.mockResolvedValue(chainFactory(getState));

      const [schema, concurrent] = await Promise.all([
        service.getCurrentFactory(),
        service.getCurrentFactory(),
      ]);

      expect(schema).toEqual({
        address: FACTORY,
        collections: {
          [COLLECTION]: {
            id: COLLECTION,
            name: 'CHINESE',
            allowed_name_length: '20',
            allowed_name_chars: [
              { SingleChar: [45] },
              { CharRangeFromTo: [19968, 40959] },
            ],
            description: 'Tokenize a unique name with up to 20.',
          },
        },
      });
      expect(concurrent).toEqual(schema);
      await expect(service.getCurrentFactory()).resolves.toEqual(schema);
      expect(getState).toHaveBeenCalledTimes(1);
    });

    it('has no collections when the chain lists none', async () => {
      configureFactory({});
      loadFromChain.mockResolvedValue(
        chainFactory(async () => ({ decodedResult: undefined })),
      );

      await expect(service.getCurrentFactory()).resolves.toEqual({
        address: FACTORY,
        collections: {},
      });
    });

    it('reads the chain again after a failed read', async () => {
      configureFactory({});
      loadFromChain.mockResolvedValue(
        chainFactory(
          jest
            .fn()
            .mockRejectedValueOnce(new Error('chain down'))
            .mockResolvedValueOnce(registry([chineseCollection])),
        ),
      );

      await expect(service.getCurrentFactory()).rejects.toThrow('chain down');

      const { collections } = await service.getCurrentFactory();
      expect(Object.keys(collections)).toEqual([COLLECTION]);
    });
  });

  describe('collection info', () => {
    const info = {
      id: COLLECTION,
      name: 'CHINESE',
      description: 'Chinese collection',
      allowed_name_length: '20',
    };
    // The per-character rules are bulky and must stay out of token responses.
    const collections = {
      [COLLECTION]: { ...info, allowed_name_chars: [{ SingleChar: [45] }] },
    };

    beforeEach(() => configureFactory(collections));

    it('is the trimmed metadata of a known collection', async () => {
      await expect(service.getCollectionInfo(COLLECTION)).resolves.toEqual(
        info,
      );
      expect(
        service.mapCollectionInfo({ collections } as any, COLLECTION),
      ).toEqual(info);
    });

    it.each([undefined, null, '', 'UNKNOWN-ak_x'])(
      'is null for %p',
      async (id) => {
        await expect(service.getCollectionInfo(id)).resolves.toBeNull();
        expect(
          service.mapCollectionInfo({ collections } as any, id),
        ).toBeNull();
      },
    );
  });
});
