require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Controller, Get, Module, UseGuards, Logger } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { ShortsAvailabilityService, shortsStartup } = require('./shorts-availability.service');
const { ShortsOptionalStartupModule } = require('./shorts-optional-startup.module');
const { ShortsMediaService } = require('./shorts-media.service');
const { ShortsRecordsService } = require('./shorts-records.service');
const { ShortsRateService } = require('./shorts-rate.service');
const { ShortsRateGuard } = require('./shorts-rate.guard');
const { ShortsAuthService } = require('./shorts-auth.service');
const { ShortsHostedBootstrapService } = require('./shorts-hosted-bootstrap.service');
const { ShortsApiPublicationService } = require('./shorts-api-publication.service');
const { ShortsHostedUploadsService } = require('./shorts-hosted-uploads.service');
const { ShortsAnalyticsService } = require('./shorts-analytics.service');
const { ShortsStreamingService } = require('./shorts-streaming.service');
const { ShortsHostingService } = require('./shorts-hosting.service');

class ProbeController { probe() { return { ok: true }; } }
Controller('startup-probe')(ProbeController);
Get()(ProbeController.prototype, 'probe', Object.getOwnPropertyDescriptor(ProbeController.prototype, 'probe'));
class ShortsProbeController { config() { return { ok: true }; } }
Controller('shorts')(ShortsProbeController);
Get('config')(ShortsProbeController.prototype, 'config', Object.getOwnPropertyDescriptor(ShortsProbeController.prototype, 'config'));
UseGuards(ShortsRateGuard)(ShortsProbeController);

for (const failure of ['worker-before-media', 'ipfs', 'metadata-and-ipfs', 'redis', null]) {
  test(`production module hooks: ${failure || 'remote media without IPFS credentials'}`, async t => {
    const saved = { ...process.env };
    t.after(() => { process.env = saved; });
    for (const key of Object.keys(process.env)) if (key.startsWith('SHORTS_')) delete process.env[key];
    process.env.NODE_ENV = 'production';
    const warnings = [], initialized = [], started = [];
    t.mock.method(Logger.prototype, 'warn', value => warnings.push(value));
    const phases = [ShortsApiPublicationService, ShortsHostedUploadsService, ShortsAnalyticsService, ShortsStreamingService, ShortsHostingService];
    class WorkerModule {}
    Module({ providers: [{ provide: 'worker', inject: [ShortsAvailabilityService], useFactory: availability => ({
      onModuleInit: () => { if (failure === 'worker-before-media') availability.disable(); },
    }) }] })(WorkerModule);
    // The same global availability provider is used by imported modules and sibling hooks.
    const { Global } = require('@nestjs/common');
    class AvailabilityModule {}
    Global()(AvailabilityModule);
    Module({ providers: [ShortsAvailabilityService], exports: [ShortsAvailabilityService] })(AvailabilityModule);
    class TestModule {}
    Module({ imports: [ShortsOptionalStartupModule, AvailabilityModule, WorkerModule],
      controllers: [ProbeController, ShortsProbeController], providers: [
        ShortsRateGuard, ShortsHostedBootstrapService,
        { provide: ShortsAuthService, useValue: { shared: false } },
        { provide: ShortsMediaService, inject: [ShortsAvailabilityService], useFactory: availability =>
          new ShortsMediaService(null, {}, { shared: true }, {}, undefined, undefined, {},
            { enabled: !['worker-before-media', 'ipfs', 'metadata-and-ipfs'].includes(failure) }, availability) },
        { provide: 'metadata', inject: [ShortsAvailabilityService], useFactory: availability => {
          const records = new ShortsRecordsService({}, {}, availability);
          records.scope = () => ({ network: 'ae_mainnet', contract: 'ct_fixture' });
          records.chain.state = { contract: 'ct_fixture', sourceHash: 'a'.repeat(64) };
          // Force a real async metadata rejection in parallel with the media hook.
          records.metadata.initialize = async () => { await Promise.resolve(); if (failure === 'metadata-and-ipfs') { initialized.push('metadata'); throw new Error('private-database-detail'); } };
          records.metadata.verifyHostedStorage = async () => {};
          records.chain.release = { network: 'ae_mainnet', contract: 'ct_fixture', sourceHash: 'a'.repeat(64) };
          if (failure !== 'metadata-and-ipfs') records.onModuleInit = async () => {};
          return records;
        } },
        { provide: 'redis', inject: [ShortsAvailabilityService], useFactory: availability => {
          const rate = Object.assign(Object.create(ShortsRateService.prototype), {
            availability, redis: { connect: async () => { if (failure === 'redis') throw new Error('private-redis-detail'); }, ping: async () => {}, disconnect: () => {} },
            pending: new Set(),
          });
          return rate;
        } },
        ...phases.map(token => ({ provide: token, useValue: {
          initialize: async () => { await Promise.resolve(); initialized.push(token.name); },
          start: () => started.push(token.name),
        } })),
      ] })(TestModule);
    const app = await NestFactory.create(TestModule, { logger: false });
    try {
      await app.listen(0, '127.0.0.1');
      assert.equal(app.get(ShortsAvailabilityService).optionalStartup, true);
      assert.equal(app.get(ShortsAvailabilityService).available, !failure);
      const base = await app.getUrl();
      assert.equal((await fetch(base + '/startup-probe')).status, 200);
      assert.equal((await fetch(base + '/shorts/config')).status, failure ? 503 : 200);
      assert.equal(started.length, failure ? 0 : 3);
      if (failure && failure !== 'redis') assert.deepEqual(initialized, failure === 'metadata-and-ipfs' ? ['metadata'] : []);
      assert.equal(warnings.length, failure && failure !== 'worker-before-media' ? 1 : 0);
      assert.ok(warnings.every(value => !value.includes('private-')));
    } finally { await app.close(); }
  });
}

test('direct IPFS validation remains strict outside the optional API', async t => {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  for (const key of Object.keys(process.env)) if (key.startsWith('SHORTS_')) delete process.env[key];
  process.env.NODE_ENV = 'production';
  for (const availability of [undefined, new ShortsAvailabilityService()]) {
    const media = new ShortsMediaService(null, undefined, undefined, undefined, undefined, undefined, {}, { enabled: false }, availability);
    await assert.rejects(media.onModuleInit(), /IPFS requires an explicit HTTPS RPC endpoint/);
    await media.onModuleDestroy();
  }
});

test('concurrent startup failures stay disabled and skip later checks until a fresh process', async t => {
  t.mock.method(Logger.prototype, 'warn', () => {});
  const availability = new ShortsAvailabilityService(true);
  let finish;
  const slow = shortsStartup(availability, 'slow', () => new Promise(resolve => { finish = resolve; }));
  await shortsStartup(availability, 'failed', async () => { throw new Error('unavailable'); });
  finish(); await slow;
  assert.equal(availability.available, false);
  await shortsStartup(availability, 'later', async () => assert.fail('disabled hook ran'));
  const restarted = new ShortsAvailabilityService(true);
  let initialized = false;
  await shortsStartup(restarted, 'healthy', async () => { initialized = true; });
  assert.equal(initialized, true);
  assert.equal(restarted.available, true);
  await assert.rejects(shortsStartup(new ShortsAvailabilityService(), 'worker', async () => { throw new Error('unavailable'); }), /unavailable/);
});

test('disabled contract initialization does not stop the shared indexer startup', async () => {
  const { ShortsPluginNetworkService } = require('../plugins/shorts/shorts-plugin-network.service');
  const { ShortsPlugin } = require('../plugins/shorts/shorts.plugin');
  const availability = new ShortsAvailabilityService(true); availability.disable();
  // No verified chain instance is available after a failed contract check.
  const network = new ShortsPluginNetworkService({}, {}, {}, availability);
  await network.onApplicationBootstrap();
  const plugin = new ShortsPlugin({}, {}, {}, {}, {}, {}, availability);
  assert.deepEqual(plugin.filters(), []);
  await plugin.updateTransactions();
  await plugin.catchUpToHeight(100);
  const strict = new ShortsPluginNetworkService({}, {}, {});
  await assert.rejects(strict.onApplicationBootstrap(), /does not match/);
  network.onModuleDestroy(); strict.onModuleDestroy(); plugin.onModuleDestroy();
});

for (const failure of ['publication', 'uploads', 'analytics', 'streaming', 'hosting']) {
  test(`hosted ${failure} failure identifies the blocked component without exposing its error`, async t => {
    const availability = new ShortsAvailabilityService(true), initialized = [], started = [], warnings = [];
    t.mock.method(Logger.prototype, 'warn', message => warnings.push(message));
    const names = ['publication', 'uploads', 'analytics', 'streaming', 'hosting'];
    const services = names.map(name => ({
      initialize: async () => { initialized.push(name); if (name === failure) throw new Error('private-connection-secret'); },
      start: () => started.push(name),
    }));
    const bootstrap = new ShortsHostedBootstrapService(...services, availability);
    await bootstrap.onApplicationBootstrap();
    assert.equal(availability.available, false);
    assert.deepEqual(initialized, names.slice(0, names.indexOf(failure) + 1));
    assert.deepEqual(started, []);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(`${failure} readiness failed`));
    assert.ok(!warnings[0].includes('private-connection-secret'));
    await bootstrap.onApplicationBootstrap();
    assert.equal(warnings.length, 1);
  });
}
