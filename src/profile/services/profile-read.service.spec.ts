import { ServiceUnavailableException } from '@nestjs/common';
import { ProfileReadService } from './profile-read.service';

const ADDRESS = 'ak_account';

type Setup = {
  cache?: Record<string, unknown>;
  account?: Record<string, unknown>;
  graph?: { getFollowCounts: (address: string) => Promise<unknown> };
  images?: () => Promise<unknown>;
};

/** One stored account, read by both the single and the batch route. */
const createService = ({ cache, account, graph, images }: Setup) => {
  const repository = (row?: Record<string, unknown>) => ({
    findOne: async () => (row ? { address: ADDRESS, ...row } : null),
    find: async () => (row ? [{ address: ADDRESS, ...row }] : []),
  });
  return new ProfileReadService(
    repository(cache) as any,
    repository(account) as any,
    { isConfigured: () => !!graph, ...graph } as any,
    { config: { enabled: !!images }, images } as any,
  );
};
const readProfile = async (setup: Setup) =>
  (await createService(setup).getProfile(ADDRESS)).profile as any;

// Real rows, batches and the feed: profile.controller.integration.spec.ts.
describe('ProfileReadService', () => {
  describe('the public name', () => {
    const everything = {
      cache: { username: 'user', chain_name: 'cached.chain' },
      account: { chain_name: 'live.chain', links: { prefaens: ' my.chain ' } },
    };

    it.each<[string, Setup, string]>([
      ['the chosen AENS name', everything, 'my.chain'],
      [
        'then the live chain name',
        { ...everything, account: { chain_name: 'live.chain' } },
        'live.chain',
      ],
      [
        'then the cached chain name',
        { ...everything, account: { chain_name: null, links: {} } },
        'cached.chain',
      ],
      ['then the username', { cache: { username: 'user' } }, 'user'],
      ['then the address', {}, ADDRESS],
    ])('is %s', async (_label, setup, name) => {
      const service = createService(setup);

      expect((await service.getProfile(ADDRESS)).public_name).toBe(name);
      expect(
        (await service.getProfilesByAddresses([ADDRESS]))[0].public_name,
      ).toBe(name);
    });
  });

  describe('linked details', () => {
    it('win over the cached ones', async () => {
      expect(
        await readProfile({
          cache: { bio: 'stale', x_username: 'stale' },
          account: { links: { bio: ' fresh ', site: ' a.test ', x: ' @Me ' } },
        }),
      ).toMatchObject({ bio: 'fresh', site: 'a.test', x_username: 'me' });
    });

    it('leave only the bio to the cache when missing', async () => {
      expect(
        await readProfile({
          cache: { bio: 'cached', x_username: 'unverified' },
          account: { links: {} },
        }),
      ).toMatchObject({ bio: 'cached', site: null, x_username: null });
    });
  });

  describe('follow counts', () => {
    it('come from the social graph', async () => {
      const counts = { followers_count: 7, following_count: 3 };

      expect(
        await readProfile({
          graph: {
            getFollowCounts: async (address) =>
              address === ADDRESS ? counts : {},
          },
        }),
      ).toMatchObject({ ...counts, social_graph_available: true });
    });

    it('are left out, not zero, while the graph is rebuilding', async () => {
      const profile = await readProfile({
        graph: {
          getFollowCounts: async () => {
            throw new ServiceUnavailableException('Projection not ready');
          },
        },
      });

      expect(profile.social_graph_available).toBe(false);
      expect(profile).not.toHaveProperty('followers_count');
      expect(profile).not.toHaveProperty('following_count');
    });

    it('do not hide any other failure', async () => {
      await expect(
        readProfile({
          graph: {
            getFollowCounts: async () => {
              throw new Error('syntax error');
            },
          },
        }),
      ).rejects.toThrow('syntax error');
    });
  });

  describe('images', () => {
    const cached = { avatarurl: 'https://old.example/a.png' };

    it('come from the media service when it is on', async () => {
      const images = { avatarurl: 'https://media.example/a.webp' };

      expect(
        await readProfile({ cache: cached, images: async () => images }),
      ).toMatchObject({ ...images, images_available: true });
    });

    it('are blank and marked unavailable when they cannot be read', async () => {
      expect(
        await readProfile({
          cache: cached,
          images: async () => {
            throw new Error('node down');
          },
        }),
      ).toMatchObject({
        avatarurl: '',
        coverurl: '',
        avatar_cid: null,
        images_available: false,
      });
    });

    it('fall back to the cached avatar when it is off', async () => {
      const profile = await readProfile({ cache: cached });

      expect(profile.avatarurl).toBe(cached.avatarurl);
      expect(profile).not.toHaveProperty('images_available');
    });
  });
});
