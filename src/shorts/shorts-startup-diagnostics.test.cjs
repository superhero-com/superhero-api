require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Logger } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { ShortsAvailabilityService, shortsStartup } = require('./shorts-availability.service');
const { ShortsServiceStartupController } = require('./shorts-service-catalog.controller');
const { ShortsServiceTransport } = require('./shorts-service-transport');
const { signServiceRequest } = require('./shorts-service-protocol');

test('startup diagnostics preserve the first failure and never expose raw exceptions', async t => {
  const logs = []; t.mock.method(Logger.prototype, 'warn', message => logs.push(message));
  const availability = new ShortsAvailabilityService(true);
  await shortsStartup(availability, 'ShortsRecordsService', async () => {
    throw Object.assign(new Error('postgres://private-fixture:secret@db/internal-table'), { code: '42P01', query: 'private-fixture' });
  });
  availability.disable('later', new Error('different-private-fixture'));
  assert.deepEqual(availability.startupStatus(), { version: 1, initialized: false,
    failure: { component: 'ShortsRecordsService', reason: 'database-migration-missing' } });
  const snapshot = availability.startupStatus(); snapshot.failure.component = 'mutated';
  assert.equal(availability.startupStatus().failure.component, 'ShortsRecordsService');
  assert.equal(logs.length, 1); assert.ok(logs[0].includes('database-migration-missing'));
  assert.ok(!JSON.stringify([logs, snapshot]).includes('private-fixture'));
  const unknown = new ShortsAvailabilityService(true);
  unknown.disable('https://private-fixture', Object.assign(new Error('private-fixture'), { code: 'private-fixture' }));
  assert.deepEqual(unknown.startupStatus().failure, { component: 'unknown', reason: 'initialization-failed' });
  await assert.rejects(shortsStartup(new ShortsAvailabilityService(false), 'strict', async () => { throw new Error('strict-failure'); }), /strict-failure/);
});

test('disabled startup status requires valid service authentication and rejects replay', async t => {
  const availability = new ShortsAvailabilityService(true);
  availability.disable('ShortsApiCoordinator', Object.assign(new Error('private-fixture'), { code: '42501' }));
  const keys = { environment: 'diagnostic-test', id: 'v1', secret: 'ab'.repeat(32) };
  const seen = new Set();
  const transport = Object.assign(Object.create(ShortsServiceTransport.prototype), {
    config: { keys, audience: 'api' },
    redis: { set: async nonce => { if (seen.has(nonce)) return null; seen.add(nonce); return 'OK'; } },
  });
  const app = await NestFactory.create({ module: class StartupStatusModule {}, controllers: [ShortsServiceStartupController], providers: [
    { provide: ShortsAvailabilityService, useValue: availability },
    { provide: ShortsServiceTransport, useValue: { authenticate: req => transport.authenticate(req) } },
  ] }, { logger: false });
  app.setGlobalPrefix('api'); await app.listen(0, '127.0.0.1'); t.after(() => app.close());
  const target = '/api/shorts/internal/health/startup', url = await app.getUrl() + target;
  assert.equal((await fetch(url)).status, 401);
  for (const bad of [{ ...keys, secret: 'cd'.repeat(32) }, { ...keys, environment: 'another-api' }])
    assert.equal((await fetch(url, { headers: signServiceRequest(bad, 'api', 'GET', target) })).status, 401);
  const headers = signServiceRequest(keys, 'api', 'GET', target);
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { version: 1, initialized: false,
    failure: { component: 'ShortsApiCoordinator', reason: 'database-permission-denied' } });
  assert.equal((await fetch(url, { headers })).status, 401);
  transport.redis.set = async () => { throw new Error('private-redis-fixture'); };
  const failed = await fetch(url, { headers: signServiceRequest(keys, 'api', 'GET', target) });
  assert.equal(failed.status, 503); assert.ok(!(await failed.text()).includes('private-redis-fixture'));
});
