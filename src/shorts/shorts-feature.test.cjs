const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ShortsFeatureModule } = require('./shorts-feature.module');
const { assertShortsEnvironment } = require('./shorts-environment');
const { NestFactory } = require('@nestjs/core');

test('disabled Shorts registers no routes, providers or background services', async () => {
  const before = process.env.ENABLE_SHORTS;
  const previousNetwork = process.env.AE_NETWORK_ID;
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
    process.env.AE_NETWORK_ID = 'ae_uat';
    process.env.ENABLE_SHORTS = 'true';
    const feature = ShortsFeatureModule.register();
    assert.equal(feature.imports.length, 1);
    assert.equal((await feature.imports[0]).module.name, 'ShortsTestnetModule');
  } finally {
    if (previousNetwork === undefined) delete process.env.AE_NETWORK_ID;
    else process.env.AE_NETWORK_ID = previousNetwork;
    if (before === undefined) delete process.env.ENABLE_SHORTS;
    else process.env.ENABLE_SHORTS = before;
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
