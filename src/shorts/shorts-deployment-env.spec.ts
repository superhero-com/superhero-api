import production from './releases/mainnet/production.json';
import { loadShortsRelease } from './shorts-release';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { serviceKeys } from './shorts-service-protocol';
import { assertShortsNetwork } from './shorts-environment';

const root = resolve(__dirname, '../..');
const workflow = readFileSync(
  join(root, '.github/workflows/ssh_deploy.yaml'),
  'utf8',
);
// Exercise the actual deployment step, including its allowlist and preflight.
const step = workflow
  .split('      - name: Generate .env.api.')[1]
  .split('\n      - name: ')[0];
const script = step
  .split('        run: |\n')[1]
  .split('\n')
  .map((line) => line.replace(/^ {10}/, ''))
  .join('\n');

const configured = {
  SHORTS_SERVICE_URL: 'https://media.example.org',
  SHORTS_SERVICE_ENVIRONMENT: 'mainnet-development',
  SHORTS_SERVICE_KEY_ID: 'development-v1',
  SHORTS_SERVICE_SECRET: 'a'.repeat(64),
  SHORTS_MEDIA_TRANSFER_RESCAN: 'true',
  SHORTS_MEDIA_TRANSFER_PREVIEW: 'true',
};

function generate(secrets: Record<string, string>, network = 'ae_mainnet') {
  const cwd = mkdtempSync(join(tmpdir(), 'shorts-deployment-env-'));
  try {
    writeFileSync(
      join(cwd, '.env.example'),
      readFileSync(join(root, '.env.example')),
    );
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        ENVIRONMENT: 'fixture',
        ALL_SECRETS: JSON.stringify(secrets),
        ALL_INPUTS: JSON.stringify({ AE_NETWORK_ID: network }),
      },
    });
    const values = Object.fromEntries(
      readFileSync(join(cwd, '.env.api.fixture'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => {
          const at = line.indexOf('=');
          return [line.slice(0, at), line.slice(at + 1)];
        }),
    );
    return { ...result, values };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe('Shorts deployment environment', () => {
  it('forwards the image signer and shared settings without copying worker secrets to the API', () => {
    const api = {
      PROFILE_MEDIA_ENABLED: 'true',
      PROFILE_MEDIA_CONTRACT: 'ct_identity',
      PROFILE_MEDIA_STORAGE_CONTRACT: production.contract,
      PROFILE_MEDIA_PROVIDER_KEY: 'sk_provider_fixture',
    };
    const worker = {
      PROFILE_MEDIA_IPFS_TOKEN: 'image-token-fixture',
      SHORTS_IPFS_TOKEN: 'shorts-token-fixture',
      PROFILE_MEDIA_CLEANUP_S3_CREDENTIALS_JSON:
        '{"accessKeyId":"cleanup-fixture"}',
    };
    const retired = {
      PROFILE_MEDIA_NODE: 'https://old-node.example',
      PROFILE_MEDIA_ORIGIN: 'https://old-web.example',
      PROFILE_MEDIA_PUBLIC_URL: 'https://old-api.example/profile-images',
    };
    const result = generate({ ...configured, ...api, ...worker, ...retired });
    expect(result.status).toBe(0);
    expect(result.values).toMatchObject(api);
    for (const key of Object.keys({ ...worker, ...retired }))
      expect(result.values).not.toHaveProperty(key);
    for (const secret of [
      api.PROFILE_MEDIA_PROVIDER_KEY,
      ...Object.values(worker),
    ]) {
      expect(result.stdout + result.stderr).not.toContain(secret);
    }
  });

  it('forwards the production contract and selects its fresh release', async () => {
    const { status, values } = generate({
      ...configured,
      SHORTS_MAINNET_CONTRACT: production.contract,
      SHORTS_SERVICE_ENVIRONMENT: 'mainnet-production',
      SHORTS_SERVICE_KEY_ID: 'production-v1',
    });
    expect(status).toBe(0);
    expect(values.SHORTS_MAINNET_CONTRACT).toBe(production.contract);
    const release = await loadShortsRelease(values);
    expect(release.contract).toBe(production.contract);
    expect(release.previousContract).toBeNull();
    expect(release.operator).toBe(production.operator);
  });

  it.each(['ae_mainnet', 'ae_uat'])(
    'forwards credentials and raw JSON for %s without a proxy secret',
    (network) => {
      const secrets = { ...configured };
      const result = generate(secrets, network);
      expect(result.status).toBe(0);
      expect(result.values).toMatchObject(secrets);
      expect(result.values.AE_NETWORK_ID).toBe(network);
      expect(result.values).not.toHaveProperty('ENABLE_SHORTS');
      expect(result.values).not.toHaveProperty('SHORTS_LIKE_SPONSOR_ENABLED');
      expect(result.values).not.toHaveProperty('SHORTS_TESTNET_MVP');
      expect(result.values.TRUST_PROXY).toBe('1');
      expect(serviceKeys(result.values)).toEqual({
        environment: secrets.SHORTS_SERVICE_ENVIRONMENT,
        id: secrets.SHORTS_SERVICE_KEY_ID,
        secret: secrets.SHORTS_SERVICE_SECRET,
      });
      expect(() => assertShortsNetwork(result.values)).not.toThrow();
      expect(result.stdout + result.stderr).not.toContain(
        secrets.SHORTS_SERVICE_SECRET,
      );
    },
  );

  it.each(['SHORTS_SERVICE_SECRET'])(
    'warns about disabled Shorts for missing %s without blocking deployment or printing secrets',
    (key) => {
      const result = generate({ ...configured, [key]: '' });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('::warning::Shorts will be disabled');
      expect(result.stdout).toContain(key);
      expect(result.stdout + result.stderr).not.toContain(
        configured.SHORTS_SERVICE_SECRET,
      );
    },
  );

  it('deploys with one shared key and excludes both retired database credential settings', () => {
    const result = generate({
      ...configured,
      SHORTS_WORKER_DB_CREDENTIALS_JSON: 'private-retired-fixture',
      SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON: 'private-retired-fixture',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('Shorts will be disabled');
    expect(result.values).not.toHaveProperty(
      'SHORTS_WORKER_DB_CREDENTIALS_JSON',
    );
    expect(result.values).not.toHaveProperty(
      'SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON',
    );
    expect(result.values.SHORTS_RATE_KEY).toBe('');
    expect(result.stdout + result.stderr).not.toContain(
      'private-retired-fixture',
    );
  });

  it('keeps Shorts disabled without requiring any media credentials', () => {
    const result = generate({});
    expect(result.status).toBe(0);
    expect(result.values).not.toHaveProperty('ENABLE_SHORTS');
    expect(result.values.SHORTS_SERVICE_SECRET).toBe('');
  });

  it('forwards the existing chain-name key and omits retired enable flags', () => {
    const result = generate({
      ...configured,
      PROFILE_CHAIN_NAME_PRIVATE_KEY: 'local-sponsor-fixture',
      ENABLE_SHORTS: 'false',
      SHORTS_LIKE_SPONSOR_ENABLED: 'false',
      SHORTS_TESTNET_MVP: '1',
    });
    expect(result.status).toBe(0);
    expect(result.values.PROFILE_CHAIN_NAME_PRIVATE_KEY).toBe(
      'local-sponsor-fixture',
    );
    expect(result.values).not.toHaveProperty('ENABLE_SHORTS');
    expect(result.values).not.toHaveProperty('SHORTS_LIKE_SPONSOR_ENABLED');
    expect(result.values).not.toHaveProperty('SHORTS_TESTNET_MVP');
    expect(result.stdout + result.stderr).not.toContain(
      'local-sponsor-fixture',
    );
  });
});
