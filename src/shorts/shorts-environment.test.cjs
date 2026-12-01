const { test } = require('node:test');
const assert = require('node:assert/strict');
const { shortsServiceOrigin, shortsJsonValue, shortsSecretValue, assertNoLegacyShortsConfiguration } = require('./shorts-environment');
const { shortsPublicConfig } = require('./shorts-public-config');

test('one HTTPS origin supports every media route and allows only explicit local HTTP development', () => {
  assert.equal(shortsServiceOrigin({SHORTS_SERVICE_URL:'https://shorts.example/'}), 'https://shorts.example');
  assert.equal(shortsServiceOrigin({SHORTS_SERVICE_URL:'http://127.0.0.1:3335'}), 'http://127.0.0.1:3335');
  assert.equal(shortsServiceOrigin({}), undefined);
  for (const url of ['http://shorts.example', 'https://user:secret@shorts.example', 'https://shorts.example/path', 'https://shorts.example/?key=secret', 'https://shorts.example/#secret']) {
    assert.throws(() => shortsServiceOrigin({SHORTS_SERVICE_URL:url}), e=>!e.message.includes('secret')&&/SHORTS_SERVICE_URL/.test(e.message));
  }
  assert.throws(() => shortsServiceOrigin({NODE_ENV:'production',SHORTS_SERVICE_URL:'http://127.0.0.1:3335'}));
});

test('runtime JSON and secrets are bounded values and invalid input never appears in errors', () => {
  assert.deepEqual(shortsJsonValue('{"key":"value"}','SETTING'), {key:'value'});
  for (const value of ['/run/secrets/secret-sentinel.json', '{"secret-sentinel":', 'null', '[]', 'x'.repeat(16385)]) {
    assert.throws(() => shortsJsonValue(value,'SETTING'), e=>/SETTING/.test(e.message)&&!e.message.includes('secret-sentinel'));
  }
  assert.equal(shortsSecretValue('a'.repeat(64),'KEY',true), 'a'.repeat(64));
  for (const value of ['/run/secrets/key', 'a'.repeat(65), 'secret-sentinel\nother']) assert.throws(() => shortsSecretValue(value,'KEY',true), /KEY/);
});

test('retired settings cannot silently select a bundled release or disable authentication', async () => {
  for (const name of ['SHORTS_DEPLOYMENT_FILE','SHORTS_CONTRACT_ARTIFACT','SHORTS_RATE_KEY_FILE','SHORTS_PRIVATE_S3_ENDPOINT','SHORTS_MODERATION_URL']) {
    const env={AE_NETWORK_ID:'ae_uat',[name]:'secret-sentinel'};
    assert.throws(() => assertNoLegacyShortsConfiguration(env), e=>e.message.includes(name)&&!e.message.includes('secret-sentinel'));
    await assert.rejects(shortsPublicConfig('deployment',env), /Replace/);
  }
});

test('the media origin requires the shared service credential and environment', () => {
  const saved = { ...process.env };
  try {
    process.env.NODE_ENV = 'test'; process.env.SHORTS_SERVICE_URL = 'https://media.example';
    delete process.env.SHORTS_SERVICE_SECRET; delete process.env.SHORTS_SERVICE_ENVIRONMENT;
    const { shortsStreamConnection } = require('./shorts-stream-connection');
    const { ShortsMediaTransferClientService } = require('./shorts-media-transfer-client.service');
    assert.throws(() => shortsStreamConnection(), /SHORTS_SERVICE/);
    assert.throws(() => new ShortsMediaTransferClientService(), /SHORTS_SERVICE/);
    process.env.SHORTS_SERVICE_SECRET = 'a'.repeat(64); process.env.SHORTS_SERVICE_ENVIRONMENT = 'test';
    assert.equal(shortsStreamConnection().origin, 'https://media.example');
    assert.equal(new ShortsMediaTransferClientService().enabled, true);
  } finally { process.env = saved; }
});


test('mainnet uses its bundled contract and rejects testnet flags and demo shortcuts', async () => {
  const { assertShortsNetwork } = require('./shorts-environment');
  const { loadShortsRelease, loadShortsArtifact } = require('./shorts-release');
  const env = { ENABLE_SHORTS: 'true', AE_NETWORK_ID: 'ae_mainnet', NODE_ENV: 'production' };
  assert.doesNotThrow(() => assertShortsNetwork(env));
  for (const name of ['SHORTS_TESTNET_MVP', 'SHORTS_DEMO_AUTO_APPROVE', 'SHORTS_DEMO_CONNECTED_WALLET'])
    assert.throws(() => assertShortsNetwork({ ...env, [name]: '1' }));
  const release = await loadShortsRelease(env);
  assert.equal(release.network, 'ae_mainnet');
  assert.equal(release.contract, 'ct_2p59ch3gniUj5sYjVMuPJRAcGtZUGhagkGfpUfnrXGDeMAZkAx');
  assert.equal(release.middleware, 'https://mainnet.aeternity.io/mdw');
  assert.ok(await loadShortsArtifact(release, env));
  await assert.rejects(loadShortsRelease({ ...env, SHORTS_DEPLOYMENT_JSON: JSON.stringify({ ...release, network: 'ae_uat' }) }));
});
