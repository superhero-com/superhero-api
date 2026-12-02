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
  ENABLE_SHORTS: 'true',
  SHORTS_SERVICE_URL: 'https://media.example.org',
  SHORTS_SERVICE_ENVIRONMENT: 'mainnet-development',
  SHORTS_SERVICE_KEY_ID: 'development-v1',
  SHORTS_SERVICE_SECRET: 'a'.repeat(64),
  SHORTS_RATE_KEY: 'b'.repeat(64),
  SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON: JSON.stringify({
    username: 'shorts_worker',
    password: 'fixture password with spaces, quotes " and = signs',
  }),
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
  it.each(['ae_mainnet', 'ae_uat'])(
    'forwards credentials and raw JSON for %s without a proxy secret',
    (network) => {
      const secrets = {
        ...configured,
        ...(network === 'ae_uat' ? { SHORTS_TESTNET_MVP: '1' } : {}),
      };
      const result = generate(secrets, network);
      expect(result.status).toBe(0);
      expect(result.values).toMatchObject(secrets);
      expect(result.values.AE_NETWORK_ID).toBe(network);
      expect(result.values.TRUST_PROXY).toBe('1');
      expect(serviceKeys(result.values)).toEqual({
        environment: secrets.SHORTS_SERVICE_ENVIRONMENT,
        id: secrets.SHORTS_SERVICE_KEY_ID,
        secret: secrets.SHORTS_SERVICE_SECRET,
      });
      expect(() => assertShortsNetwork(result.values)).not.toThrow();
      expect(
        JSON.parse(result.values.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON),
      ).toEqual(JSON.parse(secrets.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON));
      expect(result.stdout + result.stderr).not.toContain(
        secrets.SHORTS_SERVICE_SECRET,
      );
    },
  );

  it.each([
    'SHORTS_SERVICE_SECRET',
    'SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON',
  ])(
    'warns about disabled Shorts for missing %s without blocking deployment or printing secrets',
    (key) => {
      const result = generate({ ...configured, [key]: '' });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('::warning::Shorts will be disabled');
      expect(result.stdout).toContain(key);
      expect(result.stdout + result.stderr).not.toContain(
        configured.SHORTS_RATE_KEY,
      );
    },
  );

  it('forwards only the API coordinator credential name and reports the retired name as missing configuration', () => {
    const oldValue = JSON.stringify({
      username: 'old_login',
      password: 'private-retired-fixture',
    });
    const result = generate({
      ...configured,
      SHORTS_WORKER_DB_CREDENTIALS_JSON: oldValue,
    });
    expect(result.values.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON).toBe(
      configured.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON,
    );
    expect(result.values).not.toHaveProperty(
      'SHORTS_WORKER_DB_CREDENTIALS_JSON',
    );
    const legacyOnly = {
      ...configured,
      SHORTS_WORKER_DB_CREDENTIALS_JSON: oldValue,
    };
    delete legacyOnly.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON;
    const missing = generate(legacyOnly);
    expect(missing.status).toBe(0);
    expect(missing.stdout).toContain(
      'SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON',
    );
    expect(missing.values.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON).toBe('');
    expect(missing.stdout + missing.stderr).not.toContain(
      'private-retired-fixture',
    );
  });

  it('keeps Shorts disabled without requiring any media credentials', () => {
    const result = generate({});
    expect(result.status).toBe(0);
    expect(result.values.ENABLE_SHORTS).toBe('false');
    expect(result.values.SHORTS_SERVICE_SECRET).toBe('');
  });
});
