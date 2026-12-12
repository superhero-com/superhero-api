require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  AccountMemory,
  buildTx,
  Tag,
  unpackTx,
} = require('@aeternity/aepp-sdk');
const { AciContractCallEncoder } = require('@aeternity/aepp-calldata');
const { Logger } = require('@nestjs/common');
const { apiLikeSponsorConfig } = require('./shorts-like-sponsorship.config');
const {
  ShortsApiLikeSponsorService,
} = require('./shorts-api-like-sponsor.service');
const {
  ShortsLikeSponsorWorker,
} = require('./shorts-like-sponsor-worker.service');
const {
  ShortsLikeSponsorshipService,
} = require('./shorts-like-sponsorship.service');
const { ShortsAvailabilityService } = require('./shorts-availability.service');
const { ShortsTestnetModule } = require('./shorts.module');
const {
  SHORTS_LIKE_SPONSOR_CONFIG,
} = require('./shorts-like-sponsorship.config');

for (const network of ['ae_mainnet', 'ae_uat'])
  test(`API sponsorship loads bundled ${network} with one runtime key and no database credentials`, async () => {
    const payer = AccountMemory.generate();
    const config = await apiLikeSponsorConfig({
      AE_NETWORK_ID: network,
      PROFILE_CHAIN_NAME_PRIVATE_KEY: payer.secretKey,
    });
    assert.equal(config.release.network, network);
    assert.equal(config.payer, payer.address);
    assert.equal(config.storage, 'api');
    assert.equal(config.databaseUrl, undefined);
    assert.equal(config.keyJson, undefined);
    assert.equal(config.enabled, true);
    assert.equal(config.policy.maxTransactionCost, undefined);
    assert.equal(config.policy.rollingCostLimit, undefined);
  });
test('missing, malformed and legacy sponsorship configuration never reaches the hosted worker factory', async (t) => {
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  const warnings = [];
  t.mock.method(Logger.prototype, 'warn', (value) => warnings.push(value));
  Object.assign(process.env, {
    AE_NETWORK_ID: 'ae_mainnet',
  });
  delete process.env.PROFILE_CHAIN_NAME_PRIVATE_KEY;
  const module = await ShortsTestnetModule.register(true);
  const factory = module.providers.find(
    (p) => p.provide === SHORTS_LIKE_SPONSOR_CONFIG,
  ).useFactory;
  for (const key of [undefined, 'sk_private-invalid-key']) {
    if (key) process.env.PROFILE_CHAIN_NAME_PRIVATE_KEY = key;
    else delete process.env.PROFILE_CHAIN_NAME_PRIVATE_KEY;
    assert.deepEqual(await factory(), { enabled: false, storage: 'api' });
  }
  assert.ok(!warnings.join().includes('private-invalid-key'));
  assert.ok(module.providers.includes(ShortsLikeSponsorWorker));
  assert.ok(module.providers.includes(ShortsApiLikeSponsorService));
  assert.deepEqual(await apiLikeSponsorConfig({}), {
    enabled: false,
    storage: 'api',
  });
  await assert.rejects(
    apiLikeSponsorConfig({
      AE_NETWORK_ID: 'ae_mainnet',
      PROFILE_CHAIN_NAME_PRIVATE_KEY: AccountMemory.generate().secretKey,
      SHORTS_LIKE_SPONSOR_DATABASE_URL: 'postgres://private',
    }),
  );
});
test('hosted lifecycle retries startup without blocking the API, preserves ordering and stops cleanly', async (t) => {
  const events = [],
    availability = new ShortsAvailabilityService(true),
    warnings = [];
  t.mock.method(Logger.prototype, 'warn', (v) => warnings.push(v));
  let failing = true;
  const worker = {
    initialize: async () => {
      events.push('worker');
      if (failing) throw Error('sk_private-detail');
    },
    start: () => events.push('start'),
  };
  const repo = { initializeHosted: async () => events.push('database') };
  const admission = {
    initialize: async () => events.push('admission'),
    deactivate: () => events.push('off'),
  };
  const runtime = new ShortsApiLikeSponsorService(
    { release: {} },
    repo,
    worker,
    admission,
    availability,
  );
  runtime.onApplicationBootstrap();
  await runtime.pending;
  assert.equal(availability.available, true);
  assert.deepEqual(events, ['worker', 'off']);
  assert.ok(!warnings.join().includes('sk_private-detail'));
  failing = false;
  runtime.retry();
  await runtime.pending;
  assert.deepEqual(events.slice(-4), [
    'worker',
    'database',
    'admission',
    'start',
  ]);
  await runtime.onModuleDestroy();
  runtime.retry();
  assert.equal(events.at(-1), 'off');
});
test('shutdown during sponsor initialization cannot start a timer or enable admission later', async () => {
  let release;
  const waiting = new Promise((r) => {
    release = r;
  });
  const events = [];
  const runtime = new ShortsApiLikeSponsorService(
    { release: {} },
    { initializeHosted: async () => events.push('database') },
    { initialize: () => waiting, start: () => events.push('start') },
    {
      initialize: async () => events.push('admission'),
      deactivate: () => events.push('off'),
    },
    new ShortsAvailabilityService(true),
  );
  runtime.onApplicationBootstrap();
  const stopping = runtime.onModuleDestroy();
  release();
  await stopping;
  assert.deepEqual(events, ['off']);
});
test('mainnet quote follows SDK network fees, is funded, and public config never exposes signing material', async () => {
  const payer = AccountMemory.generate();
  const config = await apiLikeSponsorConfig({
    AE_NETWORK_ID: 'ae_mainnet',
    PROFILE_CHAIN_NAME_PRIVATE_KEY: payer.secretKey,
  });
  const coder = new AciContractCallEncoder(config.artifact.aci);
  const worker = new ShortsLikeSponsorWorker(config, {});
  worker.contract = {
    _calldata: { encode: (...args) => coder.encodeCall(...args) },
  };
  let balance = 1000000000000000000n;
  worker.node = {
    getRecentGasPrices: async () => [
      { minGasPrice: 83100000000n, utilization: 90 },
    ],
    getAccountByPubkey: async () => ({ kind: 'basic', balance, nonce: 0 }),
  };
  const quote = await worker.quote();
  assert.equal(quote.gasPrice, '83931000000');
  assert.ok(BigInt(quote.maxFee) > 10000000000000000n);
  const service = new ShortsLikeSponsorshipService(
    config,
    { call: async () => ({ kind: 'api', paused: false, quarantined: false }) },
    { release: config.release, state: { contract: config.release.contract } },
    {},
    undefined,
    worker,
  );
  service.ready = true;
  const publicConfig = await service.publicConfig();
  assert.equal(publicConfig.enabled, true);
  assert.equal(publicConfig.authorization, 'signed-like');
  assert.ok(!JSON.stringify(publicConfig).includes(payer.secretKey));
  worker.quoteCache = undefined;
  balance = 0n;
  assert.deepEqual(await service.publicConfig(), { enabled: false });
  assert.equal(
    service.ready,
    true,
    'funding can restore readiness without restarting',
  );
});

for (const failure of ['missing-key', 'node']) {
  test(`Nest sponsorship providers keep HTTP serving after ${failure} failure`, async (t) => {
    const { Module, Controller, Get } = require('@nestjs/common');
    const { NestFactory } = require('@nestjs/core');
    const { ShortsChainService } = require('./shorts-chain.service');
    const {
      ShortsWalletTransactionsService,
    } = require('./shorts-wallet-transactions.service');
    const {
      ShortsLikeSponsorshipRepository,
    } = require('./shorts-like-sponsorship-repository.service');
    const saved = { ...process.env };
    t.after(() => {
      process.env = saved;
    });
    for (const key of Object.keys(process.env))
      if (key.startsWith('SHORTS_')) delete process.env[key];
    Object.assign(process.env, {
      AE_NETWORK_ID: 'ae_mainnet',
    });
    delete process.env.PROFILE_CHAIN_NAME_PRIVATE_KEY;
    if (failure === 'node')
      process.env.PROFILE_CHAIN_NAME_PRIVATE_KEY =
        AccountMemory.generate().secretKey;
    let attempts = 0;
    t.mock.method(Logger.prototype, 'warn', () => {});
    t.mock.method(ShortsLikeSponsorWorker.prototype, 'initialize', async () => {
      attempts++;
      throw Error('private-node-detail');
    });
    const hosted = await ShortsTestnetModule.register(true);
    const staticProviders = Reflect.getMetadata(
      'providers',
      ShortsTestnetModule,
    );
    const providers = staticProviders.filter(
      (p) =>
        p.provide === SHORTS_LIKE_SPONSOR_CONFIG ||
        [
          ShortsLikeSponsorshipRepository,
          ShortsLikeSponsorshipService,
        ].includes(p),
    );
    class Probe {
      get() {
        return { ok: true };
      }
    }
    Controller('probe')(Probe);
    Get()(
      Probe.prototype,
      'get',
      Object.getOwnPropertyDescriptor(Probe.prototype, 'get'),
    );
    class SponsorModule {}
    Module({
      controllers: [Probe],
      providers: [
        ...providers,
        {
          provide: ShortsAvailabilityService,
          useValue: new ShortsAvailabilityService(true),
        },
        { provide: ShortsChainService, useValue: {} },
        { provide: ShortsWalletTransactionsService, useValue: {} },
      ],
    })(SponsorModule);
    const app = await NestFactory.create(
      {
        module: SponsorModule,
        providers: hosted.providers.filter(
          (p) =>
            p.provide === SHORTS_LIKE_SPONSOR_CONFIG ||
            [ShortsLikeSponsorWorker, ShortsApiLikeSponsorService].includes(p),
        ),
      },
      { logger: false, abortOnError: false },
    );
    try {
      await app.listen(0, '127.0.0.1');
      const runtime = app.get(ShortsApiLikeSponsorService);
      await runtime.pending;
      assert.equal((await fetch((await app.getUrl()) + '/probe')).status, 200);
      assert.equal(app.get(SHORTS_LIKE_SPONSOR_CONFIG).storage, 'api');
      assert.equal(app.get(ShortsAvailabilityService).available, true);
      assert.deepEqual(
        await app.get(ShortsLikeSponsorshipService).publicConfig(),
        { enabled: false },
      );
      assert.equal(attempts, failure === 'node' ? 1 : 0);
    } finally {
      await app.close();
    }
  });
}

test('Like sponsorship reuses the chain-name key in every existing supported encoding', async () => {
  const { decode } = require('@aeternity/aepp-sdk');
  const payer = AccountMemory.generate();
  const seed = Buffer.from(decode(payer.secretKey));
  for (const key of [
    payer.secretKey,
    seed.toString('hex'),
    '0x' + seed.toString('hex'),
    seed.toString('base64'),
    Buffer.concat([seed, Buffer.alloc(32)]).toString('hex'),
  ]) {
    const config = await apiLikeSponsorConfig({
      AE_NETWORK_ID: 'ae_mainnet',
      PROFILE_CHAIN_NAME_PRIVATE_KEY: key,
    });
    assert.equal(config.payer, payer.address);
    assert.equal(config.secretKey, payer.secretKey);
  }
});

// Existing deployments may still carry the removed flag; only credentials govern activation.
test('configured sponsorship starts automatically regardless of the retired enable flag', async () => {
  const payer = AccountMemory.generate();
  for (const value of [undefined, '', 'false', 'true', 'invalid']) {
    const env = { AE_NETWORK_ID: 'ae_mainnet', SHORTS_LIKE_SPONSOR_ENABLED: value };
    assert.deepEqual(await apiLikeSponsorConfig(env), { enabled: false, storage: 'api' });
    const config = await apiLikeSponsorConfig({ ...env, PROFILE_CHAIN_NAME_PRIVATE_KEY: payer.secretKey });
    assert.equal(config.enabled, true);
    assert.equal(config.payer, payer.address);
  }
  for (const key of ['', '   '])
    assert.deepEqual(await apiLikeSponsorConfig({ PROFILE_CHAIN_NAME_PRIVATE_KEY: key }), { enabled: false, storage: 'api' });
});
