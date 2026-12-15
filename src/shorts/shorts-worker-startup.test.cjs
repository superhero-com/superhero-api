require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Module, Controller, Get, Logger, UnauthorizedException } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { DataSource } = require('typeorm');
const { ShortsApiCoordinator, ShortsWorkerApiController } = require('./shorts-worker-api.module');
const { ShortsServiceTransport } = require('./shorts-service-transport');
const { loadShortsRelease } = require('./shorts-release');
const { ShortsAvailabilityService } = require('./shorts-availability.service');

class ProbeController { probe() { return { ok: true }; } }
Controller('startup-probe')(ProbeController);
Get()(ProbeController.prototype, 'probe', Object.getOwnPropertyDescriptor(ProbeController.prototype, 'probe'));

for (const failure of ['connect', 'authority', 'coordinator-schema', 'http-schema', 'capacity-schema', null]) {
  test(`API coordinator startup ${failure || 'success'} preserves API availability and HTTP authorization`, async t => {
    const saved = { ...process.env }; t.after(() => { process.env = saved; });
    Object.assign(process.env, { NODE_ENV: 'production', AE_NETWORK_ID: 'ae_mainnet' });
    delete process.env.SHORTS_DEPLOYMENT_JSON;
    delete process.env.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON;
    delete process.env.SHORTS_WORKER_DB_CREDENTIALS_JSON;
    const release = await loadShortsRelease();
    let queries = 0;
    const warnings = [];
    t.mock.method(Logger.prototype, 'warn', message => warnings.push(message));
    const db = { isInitialized: failure !== 'connect', query: async () => {
      queries++;
      if (['connect', 'authority'].includes(failure)) throw new Error('database unavailable: private-fixture');
      if (queries === 1) return [{ result: { apiCoordinatorVersion: failure === 'coordinator-schema' ? 0 : 1,
        httpOperationsVersion: failure === 'http-schema' ? 0 : 1, capacityDeferVersion: 1 } }];
      if (queries === 2) return [{ ready: failure !== 'capacity-schema' }];
      return [{ result: { verified: true } }];
    } };
    const availability = new ShortsAvailabilityService();
    const coordinator = new ShortsApiCoordinator(db, availability);
    class TestModule {}
    Module({ controllers: [ProbeController, ShortsWorkerApiController], providers: [
      { provide: ShortsApiCoordinator, useValue: coordinator },
      { provide: ShortsServiceTransport, useValue: { authenticate: async req => {
        if (req.headers.authorization !== 'fixture-authority') throw new UnauthorizedException();
      } } },
    ] })(TestModule);
    const app = await NestFactory.create(TestModule, { logger: false });
    try {
      await app.listen(0, '127.0.0.1');
      const origin = await app.getUrl();
      assert.equal((await fetch(origin + '/startup-probe')).status, 200);
      assert.equal(availability.available, !failure);
      const request = { operationId: randomUUID(), action: 'verify', data: {
        network: release.network, contract: release.contract, sourceHash: release.sourceHash,
      } };
      const send = (body, authenticated = true) => fetch(origin + '/shorts/internal/worker/v1/operations', {
        method: 'POST', headers: { 'content-type': 'application/json', ...(authenticated ? { authorization: 'fixture-authority' } : {}) },
        body: JSON.stringify(body),
      });
      const before = queries;
      assert.equal((await send(request, false)).status, 401);
      assert.equal(queries, before);
      assert.equal((await send(request)).status, failure ? 503 : 200);
      if (failure) {
        assert.equal((await send({})).status, 503);
        assert.equal(queries, before);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /API database connection and coordinator migrations/);
        assert.ok(!warnings[0].includes('private-fixture'));
      } else {
        assert.equal(warnings.length, 0);
        assert.equal((await send({ ...request, data: { ...request.data, network: 'ae_uat' } })).status, 400);
        assert.equal(queries, before + 1);
      }
    } finally { await app.close(); }
    await assert.rejects(coordinator.run({}), { status: 503 });
    assert.equal(db.isInitialized, failure !== 'connect'); // Coordinator never closes the API-owned pool.
  });
}

test('a missing coordinator migration leaves the primary database usable', { skip: !process.env.SHORTS_TEST_PG_URL }, async t => {
  const url = new URL(process.env.SHORTS_TEST_PG_URL);
  assert.equal(url.hostname, '127.0.0.1');
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  Object.assign(process.env, {
    NODE_ENV: 'production', AE_NETWORK_ID: 'ae_mainnet',
  });
  delete process.env.SHORTS_DEPLOYMENT_JSON;
  const primary = await new DataSource({ type: 'postgres', host: url.hostname, port: Number(url.port),
    username: url.username, password: url.password, database: url.pathname.slice(1) }).initialize();
  const coordinator = new ShortsApiCoordinator(primary);
  t.after(async () => { await coordinator.onModuleDestroy(); await primary.destroy(); });
  const warnings = [];
  t.mock.method(Logger.prototype, 'warn', message => warnings.push(message));
  await coordinator.onApplicationBootstrap();
  assert.equal(warnings.length, 1);
  await assert.rejects(coordinator.run({}), { status: 503 });
  assert.deepEqual(await primary.query('SELECT 1 AS ok'), [{ ok: 1 }]);
});

for (const network of ['ae_mainnet', 'ae_uat']) {
  test(`cold ${network} runtime initializes before the imported API coordinator is checked`, {
    skip: !process.env.SHORTS_TEST_PG_URL,
  }, async t => {
    const url = new URL(process.env.SHORTS_TEST_PG_URL); assert.equal(url.hostname, '127.0.0.1');
    const saved = { ...process.env }; t.after(() => { process.env = saved; });
    Object.assign(process.env, { AE_NETWORK_ID: network, NODE_ENV: 'production' });
    delete process.env.SHORTS_DEPLOYMENT_JSON;
    const release = await loadShortsRelease();
    const scope = { network, contract: release.contract };
    const schema = 'shorts_startup_' + randomUUID().replaceAll('-', '');
    const admin = await new DataSource({ type: 'postgres', url: url.href }).initialize();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const db = await new DataSource({ type: 'postgres', url: url.href, schema,
      extra: { options: `-c search_path=${schema}` } }).initialize();
    let app;
    t.after(async () => { await app?.close(); await db.destroy(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.destroy(); });
    const migrations = require('./testing/schema-migrations.cjs');
    await db.transaction(async manager => {
      for (const name of ['ShortsMetadata','ShortsWorkers','ShortsWorkerAuthority','ShortsProcessingCapacity',
        'ShortsWorkerBackpressure','ShortsOriginalContent','ShortsWorkerHttp','ShortsApiCoordinator'])
        await new migrations[name]().up(manager);
    });
    const { ShortsMetadataService } = require('./shorts-metadata.service');
    const { ShortsRecordsService } = require('./shorts-records.service');
    const metadata = new ShortsMetadataService(db);
    // Storage readiness has its own integration coverage; exercise real runtime
    // creation here without requiring unrelated upload-budget tables.
    t.mock.method(metadata, 'verifyHostedStorage', async () => {});
    const availability = new ShortsAvailabilityService(true);
    const chain = { state: { contract: release.contract, sourceHash: release.sourceHash }, release };
    const records = new ShortsRecordsService(chain, metadata, availability);
    const coordinator = new ShortsApiCoordinator(db, availability);
    class ImportedWorkerModule {}
    Module({ controllers: [ShortsWorkerApiController], providers: [
      { provide: ShortsApiCoordinator, useValue: coordinator },
      { provide: ShortsServiceTransport, useValue: { authenticate: async () => {} } },
    ] })(ImportedWorkerModule);
    class ParentModule {}
    Module({ imports: [ImportedWorkerModule], providers: [{ provide: ShortsRecordsService, useValue: records }] })(ParentModule);
    assert.equal((await db.query('SELECT count(*)::int n FROM shorts_runtime'))[0].n, 0);
    app = await NestFactory.create(ParentModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    assert.equal(availability.available, true);
    assert.equal((await db.query('SELECT count(*)::int n FROM shorts_runtime WHERE network=$1 AND contract=$2', [network, release.contract]))[0].n, 1);
    const response = await fetch((await app.getUrl()) + '/shorts/internal/worker/v1/operations', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operationId: randomUUID(), action: 'verify', data: { ...scope, sourceHash: release.sourceHash } }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).result.apiCoordinatorVersion, 1);
  });
}

test('an earlier optional startup failure skips coordinator readiness without reopening Shorts', async t => {
  const availability = new ShortsAvailabilityService(true); availability.disable();
  const coordinator = new ShortsApiCoordinator({ isInitialized: true, query: async () => assert.fail('disabled coordinator queried the database') }, availability);
  const warnings = []; t.mock.method(Logger.prototype, 'warn', message => warnings.push(message));
  await coordinator.onApplicationBootstrap();
  assert.equal(availability.available, false);
  await assert.rejects(coordinator.run({}), { status: 503 });
  assert.deepEqual(warnings, []);
});
