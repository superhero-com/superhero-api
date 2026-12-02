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
  await coordinator.onModuleInit();
  assert.equal(warnings.length, 1);
  await assert.rejects(coordinator.run({}), { status: 503 });
  assert.deepEqual(await primary.query('SELECT 1 AS ok'), [{ ok: 1 }]);
});
