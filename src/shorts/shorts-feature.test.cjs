const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ShortsFeatureModule } = require('./shorts-feature.module');
const { assertShortsEnvironment } = require('./shorts-environment');
const { NestFactory } = require('@nestjs/core');
const { Module, Controller, Get, Logger } = require('@nestjs/common');
const configured = {
  ENABLE_SHORTS: 'true', AE_NETWORK_ID: 'ae_mainnet', SHORTS_TESTNET_MVP: '0',
  SHORTS_SERVICE_URL: 'https://media.example.org', SHORTS_SERVICE_ENVIRONMENT: 'test',
  SHORTS_SERVICE_SECRET: 'ab'.repeat(32), SHORTS_RATE_KEY: 'cd'.repeat(32),
  SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON: JSON.stringify({ username: 'shorts_worker', password: 'test-only' }),
};

test('disabled Shorts registers no routes, providers or background services', async () => {
  const saved = { ...process.env };
  try {
    for (const value of [undefined, '', 'false', '1', 'TRUE']) {
      if (value === undefined) delete process.env.ENABLE_SHORTS;
      else process.env.ENABLE_SHORTS = value;
      const feature = ShortsFeatureModule.register();
      assert.deepEqual(feature.imports, []);
      assert.throws(assertShortsEnvironment, /disabled/);
      const app = await NestFactory.create(feature, { logger: false });
      await app.listen(0, '127.0.0.1');
      try {
        assert.equal((await fetch(`${await app.getUrl()}/shorts/config`)).status, 404);
        assert.equal((await fetch(`${await app.getUrl()}/shorts/wallet-transactions/unknown`)).status, 404);
      } finally { await app.close(); }
    }
    assert.equal(Object.keys(require.cache).some(path => path.endsWith('/shorts-store.service.ts')), false);
    Object.assign(process.env, configured);
    const feature = ShortsFeatureModule.register();
    assert.equal(feature.imports.length, 2);
    assert.equal((await feature.imports[1]).module.name, 'ShortsTestnetModule');
  } finally {
    process.env = saved;
  }
});

test('hosted Shorts allows both networks without a website origin and rejects demo settings', () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, {
      ENABLE_SHORTS: 'true', NODE_ENV: 'production',
      SHORTS_DEMO_AUTO_APPROVE: '0', SHORTS_DEMO_CONNECTED_WALLET: '0',
    });
    delete process.env.SHORTS_DATA_DIR;
    for (const network of ['ae_uat', 'ae_mainnet']) {
      process.env.AE_NETWORK_ID = network;
      process.env.SHORTS_TESTNET_MVP = network === 'ae_uat' ? '1' : '0';
      for (const origin of [undefined, 'http://staging.example.com', 'https://another.example.com']) {
        if (origin === undefined) delete process.env.SHORTS_WEB_ORIGIN; else process.env.SHORTS_WEB_ORIGIN = origin;
        assert.doesNotThrow(assertShortsEnvironment);
      }
      for (const [key, value] of Object.entries({
        AE_NETWORK_ID: 'unsupported', SHORTS_DEMO_CONNECTED_WALLET: '1', SHORTS_DEMO_AUTO_APPROVE: '1',
        SHORTS_TESTNET_MVP: network === 'ae_uat' ? '0' : '1',
      })) {
        const before = process.env[key]; process.env[key] = value;
        assert.throws(assertShortsEnvironment);
        process.env[key] = before;
      }
    }
  } finally { process.env = saved; }
});


test('incomplete or invalid hosted Shorts settings leave the API listening without Shorts', async t => {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  const warnings = [];
  t.mock.method(Logger.prototype, 'warn', message => warnings.push(message));
  class ProbeController { probe() { return { ok: true }; } }
  Controller('startup-probe')(ProbeController);
  Get()(ProbeController.prototype, 'probe', Object.getOwnPropertyDescriptor(ProbeController.prototype, 'probe'));
  const cases = Object.keys(configured).filter(key => !['ENABLE_SHORTS', 'SHORTS_TESTNET_MVP'].includes(key))
    .flatMap(key => [undefined, '', '  '].map(value => [key, value]));
  cases.push(['AE_NETWORK_ID', 'unsupported'], ['SHORTS_SERVICE_SECRET', 'invalid-secret-value'],
    ['SHORTS_RATE_KEY', 'invalid-rate-key'], ['SHORTS_SERVICE_URL', 'https://user:secret@example.org'],
    ['SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON', '{invalid-secret-json'],
    ['SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON', JSON.stringify({ username: 'worker', password: ' ' })]);
  for (const [key, value] of cases) {
    Object.assign(process.env, configured, { NODE_ENV: 'production' });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    const feature = ShortsFeatureModule.register();
    assert.deepEqual(feature.imports, [], key);
    class TestModule {}
    Module({ imports: [feature], controllers: [ProbeController] })(TestModule);
    const app = await NestFactory.create(TestModule, { logger: false });
    try {
      await app.listen(0, '127.0.0.1');
      const origin = await app.getUrl();
      assert.equal((await fetch(origin + '/startup-probe')).status, 200, key);
      assert.equal((await fetch(origin + '/shorts/config')).status, 404, key);
      assert.equal((await fetch(origin + '/shorts/internal/worker/v1/operations', { method: 'POST' })).status, 404, key);
    } finally { await app.close(); }
  }
  assert.equal(warnings.length, cases.length);
  assert.ok(warnings.every(message => !message.includes('invalid-secret') && !message.includes(configured.SHORTS_SERVICE_SECRET)));
  for (const network of ['ae_mainnet', 'ae_uat']) {
    Object.assign(process.env, configured, { AE_NETWORK_ID: network, SHORTS_TESTNET_MVP: network === 'ae_uat' ? '1' : '0' });
    const feature = ShortsFeatureModule.register();
    assert.equal((await feature.imports[1]).module.name, 'ShortsTestnetModule');
  }
});
