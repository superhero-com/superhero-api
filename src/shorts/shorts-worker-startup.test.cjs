require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Module, Controller, Get, Logger, UnauthorizedException } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { DataSource } = require('typeorm');
const { ShortsDatabaseService } = require('./shorts-database.service');
const { ShortsApiCoordinator, ShortsWorkerApiController } = require('./shorts-worker-api.module');
const { ShortsServiceTransport } = require('./shorts-service-transport');
const { loadShortsRelease } = require('./shorts-release');
const { ShortsAvailabilityService } = require('./shorts-availability.service');

class ProbeController { probe() { return { ok: true }; } }
Controller('startup-probe')(ProbeController);
Get()(ProbeController.prototype, 'probe', Object.getOwnPropertyDescriptor(ProbeController.prototype, 'probe'));

for (const failure of ['missing', 'legacy-name', 'malformed', 'primary-login', 'connect', 'authority', 'http-schema', 'capacity-schema', null]) {
  test(`worker startup ${failure || 'success'} preserves API availability and worker authorization`, async t => {
    const saved = { ...process.env };
    t.after(() => { process.env = saved; });
    Object.assign(process.env, {
      NODE_ENV: 'production', AE_NETWORK_ID: 'ae_mainnet',
      SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON: JSON.stringify({ username: failure === 'primary-login' ? 'api_owner' : 'worker', password: 'private-fixture' }),
    });
    delete process.env.SHORTS_DEPLOYMENT_JSON;
    if (failure === 'legacy-name') {
      process.env.SHORTS_WORKER_DB_CREDENTIALS_JSON = process.env.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON;
      delete process.env.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON;
    }
    if (failure === 'missing') delete process.env.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON;
    if (failure === 'malformed') process.env.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON = '{private-fixture';
    const release = await loadShortsRelease();
    let connects = 0, closes = 0, queries = 0;
    const warnings = [];
    t.mock.method(Logger.prototype, 'warn', message => warnings.push(message));
    t.mock.method(ShortsDatabaseService.prototype, 'onModuleInit', async function () {
      connects++;
      if (failure === 'connect') throw new Error('password authentication failed: private-fixture');
      this.isInitialized = true;
    });
    t.mock.method(ShortsDatabaseService.prototype, 'onModuleDestroy', async function () {
      closes++; this.isInitialized = false;
    });
    t.mock.method(ShortsDatabaseService.prototype, 'query', async () => {
      queries++;
      if (failure === 'authority') throw new Error('authority unavailable: private-fixture');
      if (queries === 1) return [{ result: { httpOperationsVersion: failure === 'http-schema' ? 0 : 1, capacityDeferVersion: 1 } }];
      if (queries === 2) return [{ ready: failure !== 'capacity-schema' }];
      return [{ result: { verified: true } }];
    });
    const primary = new DataSource({ type: 'postgres', host: '127.0.0.1', username: 'api_owner' });
    const availability = new ShortsAvailabilityService();
    const coordinator = new ShortsApiCoordinator(primary, availability);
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
        assert.equal((await send({})).status, 503); // No uninitialized scope dereference.
        assert.equal(queries, before); // Failed pools are never used for work.
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON/);
        assert.ok(!warnings[0].includes('private-fixture'));
        const hasPool = !['missing', 'legacy-name', 'malformed', 'primary-login'].includes(failure);
        assert.equal(connects, hasPool ? 1 : 0);
        assert.equal(closes, hasPool ? 1 : 0);
      } else {
        assert.equal(warnings.length, 0);
        assert.equal((await send({ ...request, data: { ...request.data, network: 'ae_uat' } })).status, 400);
        assert.equal(queries, before + 1);
      }
    } finally { await app.close(); }
    await assert.rejects(coordinator.run({}), { status: 503 });
    assert.equal(closes, connects ? 1 : 0);
  });
}

test('a real missing PostgreSQL worker login leaves the primary database usable', { skip: !process.env.SHORTS_TEST_PG_URL }, async t => {
  const url = new URL(process.env.SHORTS_TEST_PG_URL);
  assert.equal(url.hostname, '127.0.0.1');
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  Object.assign(process.env, {
    NODE_ENV: 'production', AE_NETWORK_ID: 'ae_mainnet',
    SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON: JSON.stringify({ username: 'missing_' + randomUUID().replaceAll('-', ''), password: randomUUID() }),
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
