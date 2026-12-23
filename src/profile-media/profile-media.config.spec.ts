import { AccountMemory, encode, Encoding } from '@aeternity/aepp-sdk';
import { NETWORKS } from '../configs/network';
import { ProfileMediaChain } from './profile-media-chain.service';
import { profileMediaConfig, profileMediaOrigin } from './profile-media.config';
import { ProfileMediaOperations } from './profile-media-operations.module';

describe('profile media configuration', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'production',
      AE_NETWORK_ID: 'ae_mainnet',
      PROFILE_MEDIA_ENABLED: 'true',
      PROFILE_MEDIA_CONTRACT: encode(
        Buffer.alloc(32, 1),
        Encoding.ContractAddress,
      ),
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [
      'ae_mainnet',
      'mainnet-production',
      'https://superhero.com',
      'https://api.superhero.com',
    ],
    [
      'ae_mainnet',
      'mainnet-development',
      'https://dev.superhero.chat',
      'https://api.dev.superhero.chat',
    ],
    [
      'ae_uat',
      'testnet-development',
      'https://superhero.stream',
      'https://superhero.stream',
    ],
  ] as const)(
    'uses the shared node and public origins for %s / %s',
    (network, environment, origin, api) => {
      process.env.AE_NETWORK_ID = network;
      process.env.SHORTS_SERVICE_ENVIRONMENT = environment;
      process.env.SHORTS_SERVICE_URL = 'https://storage.example';
      jest.replaceProperty(NETWORKS[network], 'url', 'https://node.example');
      expect(profileMediaConfig()).toMatchObject({
        node: 'https://node.example',
        origin,
        publicUrl: `${api}/profile-images`,
      });
    },
  );

  it('keeps the configured website and API origins separate on a custom deployment', () => {
    process.env.SHORTS_WEB_ORIGIN = 'https://web.example/';
    process.env.SUPERHERO_API_URL = 'https://api.example/';
    expect(profileMediaConfig()).toMatchObject({
      origin: 'https://web.example',
      publicUrl: 'https://api.example/profile-images',
    });
  });

  it('accepts extra sign-in origins from PROFILE_MEDIA_WEB_ORIGINS', () => {
    process.env.SHORTS_SERVICE_ENVIRONMENT = 'mainnet-development';
    process.env.PROFILE_MEDIA_WEB_ORIGINS =
      ' https://pr-1-superhero.stg.service.aepps.com/ , https://dev.superhero.chat';
    const config = profileMediaConfig();
    expect(config.origin).toBe('https://dev.superhero.chat');
    expect(config.origins).toEqual([
      'https://dev.superhero.chat',
      'https://pr-1-superhero.stg.service.aepps.com',
    ]);
    expect(
      profileMediaOrigin(
        config,
        'https://pr-1-superhero.stg.service.aepps.com',
      ),
    ).toBe('https://pr-1-superhero.stg.service.aepps.com');
    for (const other of [undefined, 'https://evil.example', 'null'])
      expect(profileMediaOrigin(config, other)).toBe(
        'https://dev.superhero.chat',
      );
  });

  it('keeps a single sign-in origin by default and rejects untrusted extras', () => {
    expect(profileMediaConfig().origins).toEqual(['https://superhero.com']);
    process.env.PROFILE_MEDIA_WEB_ORIGINS = 'http://insecure.example';
    expect(profileMediaConfig).toThrow(/endpoint/);
  });

  it('takes the daily limit of post images from the environment', () => {
    const name = 'PROFILE_MEDIA_POST_UPLOADS_PER_DAY';
    expect(profileMediaConfig().postUploadsPerDay).toBe(100);
    process.env[name] = '';
    expect(profileMediaConfig().postUploadsPerDay).toBe(100);
    process.env[name] = '500';
    expect(profileMediaConfig().postUploadsPerDay).toBe(500);
    for (const value of ['0', '-1', '1.5', 'many', '100001']) {
      process.env[name] = value;
      expect(profileMediaConfig).toThrow(name);
    }
  });

  it.each(['SHORTS_WEB_ORIGIN', 'SUPERHERO_API_URL'])(
    'validates %s as a trusted HTTPS origin in production',
    (name) => {
      for (const value of [
        'http://example.com',
        'https://example.com/path',
        'https://user@example.com',
      ]) {
        process.env[name] = value;
        expect(profileMediaConfig).toThrow(/endpoint/);
      }
    },
  );

  it('validates the provider without IPFS credentials and returns only its public address', () => {
    const account = AccountMemory.generate();
    process.env.PROFILE_MEDIA_PROVIDER_KEY = account.secretKey;
    expect(new ProfileMediaOperations().key()).toEqual({
      provider: account.address,
    });
    expect(JSON.stringify(profileMediaConfig())).not.toContain(
      account.secretKey,
    );
  });

  it('rejects missing, file, public and malformed keys before contacting the node', async () => {
    const operations = new ProfileMediaOperations();
    for (const key of [
      '',
      '/run/secrets/provider',
      AccountMemory.generate().address,
      'sk_invalid',
    ]) {
      process.env.PROFILE_MEDIA_PROVIDER_KEY = key;
      expect(() => operations.key()).toThrow(/PROFILE_MEDIA_PROVIDER_KEY/);
      const chain = new ProfileMediaChain(profileMediaConfig());
      await expect(chain.onModuleInit()).rejects.toThrow(
        /PROFILE_MEDIA_PROVIDER_KEY/,
      );
    }
  });

  it('requires no credentials while disabled', async () => {
    process.env.PROFILE_MEDIA_ENABLED = 'false';
    const config = profileMediaConfig();
    await new ProfileMediaChain(config).onModuleInit();
  });

  it.each([
    'PROFILE_MEDIA_PROVIDER_KEY_FILE',
    'PROFILE_MEDIA_IPFS_TOKEN_FILE',
    'PROFILE_MEDIA_CLEANUP_S3_CREDENTIALS_FILE',
  ])('reports the retired setting %s without reading it', (name) => {
    process.env[name] = '/missing/secret';
    expect(profileMediaConfig).toThrow(new RegExp(name));
  });
});
