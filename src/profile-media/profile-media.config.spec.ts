import { AccountMemory, encode, Encoding } from '@aeternity/aepp-sdk';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { NETWORKS } from '../configs/network';
import { ProfileMediaChain } from './profile-media-chain.service';
import {
  profileMediaConfig,
  profileMediaIpfsConfig,
} from './profile-media.config';
import { ProfileMediaOperations } from './profile-media-operations.module';
import { PROFILE_MEDIA_CLEANUP_BUCKET } from './profile-media-source-cleanup.service';
import { ProfileMediaStorage } from './profile-media-storage.service';
import { ProfileMediaWorkerModule } from './profile-media-worker.module';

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
    expect(profileMediaIpfsConfig(config)).toBeNull();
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

  it('uses nonempty IPFS overrides independently and fails closed on invalid values', () => {
    const config = profileMediaConfig();
    const api = 'https://shorts.example/api/v0';
    const token = 'a'.repeat(64);
    process.env.SHORTS_IPFS_API = api;
    process.env.SHORTS_IPFS_TOKEN = token;
    process.env.PROFILE_MEDIA_IPFS_TOKEN = 'b'.repeat(64);
    expect(profileMediaIpfsConfig(config)).toEqual({
      api,
      token: 'b'.repeat(64),
    });
    process.env.PROFILE_MEDIA_IPFS_TOKEN = '';
    process.env.PROFILE_MEDIA_IPFS_API = 'https://images.example/api/v0';
    expect(profileMediaIpfsConfig(config)).toEqual({
      api: 'https://images.example/api/v0',
      token,
    });
    process.env.PROFILE_MEDIA_IPFS_TOKEN = '/missing/token';
    expect(() => profileMediaIpfsConfig(config)).toThrow(
      /PROFILE_MEDIA_IPFS_TOKEN/,
    );
    process.env.PROFILE_MEDIA_IPFS_API = 'http://images.example/api/v0';
    expect(() => profileMediaIpfsConfig(config)).toThrow(/endpoint/);
  });

  it('runs the worker with Shorts IPFS and separate cleanup credentials, without a provider key', async () => {
    const api = 'https://shorts.example/api/v0';
    const token = 'a'.repeat(64);
    const credentials = {
      accessKeyId: 'cleanup',
      secretAccessKey: 'cleanup-fixture',
    };
    Object.assign(process.env, {
      PROFILE_MEDIA_IPFS_API: '',
      PROFILE_MEDIA_IPFS_TOKEN: '',
      SHORTS_IPFS_API: api,
      SHORTS_IPFS_TOKEN: token,
      SHORTS_SERVICE_URL: 'https://storage.example',
      SHORTS_PRIVATE_S3_REGION: 'us-east-1',
      SHORTS_PRIVATE_S3_BUCKET: 'media',
      SHORTS_PRIVATE_S3_CREDENTIALS_JSON: JSON.stringify({
        accessKeyId: 'reader',
        secretAccessKey: 'reader-fixture',
      }),
      SHORTS_PRIVATE_ENCRYPTION_KEYS_JSON: JSON.stringify({
        activeKeyId: 'v1',
        keys: { v1: 'd'.repeat(64) },
      }),
      PROFILE_MEDIA_CLEANUP_S3_CREDENTIALS_JSON: JSON.stringify(credentials),
    });
    const worker = await Test.createTestingModule({
      imports: [ProfileMediaWorkerModule],
    })
      .overrideProvider(DataSource)
      .useValue({ options: { type: 'postgres' } })
      .compile();
    try {
      expect(worker.get(PROFILE_MEDIA_CLEANUP_BUCKET).credentials).toEqual(
        credentials,
      );
      const cid = 'bafy' + 'a'.repeat(55);
      const block = 'bafy' + 'b'.repeat(55);
      const request = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify({ Ref: block })));
      await expect(
        worker.get(ProfileMediaStorage).blocks(cid),
      ).resolves.toEqual([block, cid]);
      expect(request).toHaveBeenCalledWith(
        `${api}/refs?arg=${cid}&recursive=true&unique=true`,
        expect.objectContaining({
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
    } finally {
      await worker.close();
    }
  });
});
