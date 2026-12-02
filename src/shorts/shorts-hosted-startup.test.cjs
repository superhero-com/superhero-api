require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Module, Controller, Get, UseGuards, Logger, UnauthorizedException } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { ShortsAvailabilityService } = require('./shorts-availability.service');
const { ShortsHostedBootstrapService } = require('./shorts-hosted-bootstrap.service');
const { ShortsApiPublicationService } = require('./shorts-api-publication.service');
const { ShortsHostedUploadsService } = require('./shorts-hosted-uploads.service');
const { ShortsAnalyticsService } = require('./shorts-analytics.service');
const { ShortsStreamingService } = require('./shorts-streaming.service');
const { ShortsHostingService } = require('./shorts-hosting.service');
const { ShortsAuthService } = require('./shorts-auth.service');
const { ShortsServiceTransport } = require('./shorts-service-transport');
const { ShortsRateGuard } = require('./shorts-rate.guard');
const { ShortsServiceGuard } = require('./shorts-service-catalog.controller');
const { ShortsStorageControlGuard } = require('./shorts-storage-control.controller');
const { ShortsPrivateInputCleanupControlGuard } = require('./shorts-private-input-cleanup-control.controller');
const { ShortsSocketService } = require('./shorts-socket.service');

class ProbeController { probe() { return { ok: true }; } }
Controller('startup-probe')(ProbeController);
Get()(ProbeController.prototype, 'probe', Object.getOwnPropertyDescriptor(ProbeController.prototype, 'probe'));
class ShortsProbeController { config() { return { ok: true }; } }
Controller('shorts')(ShortsProbeController);
Get('config')(ShortsProbeController.prototype, 'config', Object.getOwnPropertyDescriptor(ShortsProbeController.prototype, 'config'));
UseGuards(ShortsRateGuard)(ShortsProbeController);
class InternalProbeController { probe() { return { ok: true }; } }
Controller('shorts/internal/probe')(InternalProbeController);
Get()(InternalProbeController.prototype, 'probe', Object.getOwnPropertyDescriptor(InternalProbeController.prototype, 'probe'));
UseGuards(ShortsServiceGuard)(InternalProbeController);
const phases = ['publication', 'uploads', 'analytics', 'streaming', 'hosting'];
const tokens = [ShortsApiPublicationService, ShortsHostedUploadsService, ShortsAnalyticsService, ShortsStreamingService, ShortsHostingService];
for (const failure of ['worker', ...phases, null]) {
  test(`hosted startup ${failure || 'success'} keeps the API listening and gates all Shorts work`, async t => {
    const initialized = [], started = [];
    const availability = new ShortsAvailabilityService();
    if (failure === 'worker') availability.disable();
    const warnings = [];
    t.mock.method(Logger.prototype, 'warn', message => warnings.push(message));
    class TestModule {}
    Module({ controllers: [ProbeController, ShortsProbeController, InternalProbeController], providers: [
      ShortsHostedBootstrapService, ShortsRateGuard, ShortsServiceGuard,
      { provide: ShortsAvailabilityService, useValue: availability },
      { provide: ShortsAuthService, useValue: { shared: false } },
      { provide: ShortsServiceTransport, useValue: { authenticate: async req => {
        if (req.headers.authorization !== 'fixture-authority') throw new UnauthorizedException();
      } } },
      ...phases.map((phase, i) => ({ provide: tokens[i], useValue: {
        initialize: async () => { initialized.push(phase); if (phase === failure) throw new Error('private-fixture'); },
        start: () => started.push(phase),
      } })),
    ] })(TestModule);
    const app = await NestFactory.create(TestModule, { logger: false });
    try {
      await app.listen(0, '127.0.0.1');
      const origin = await app.getUrl();
      assert.equal((await fetch(origin + '/startup-probe')).status, 200);
      assert.equal((await fetch(origin + '/shorts/config')).status, failure ? 503 : 200);
      assert.equal((await fetch(origin + '/shorts/internal/probe')).status, 401);
      assert.equal((await fetch(origin + '/shorts/internal/probe', { headers: { authorization: 'fixture-authority' } })).status, failure ? 503 : 200);
      assert.equal(availability.available, !failure);
      assert.deepEqual(started, failure ? [] : ['analytics', 'streaming', 'hosting']);
      assert.deepEqual(initialized, failure === 'worker' ? [] : failure ? phases.slice(0, phases.indexOf(failure) + 1) : phases);
      assert.ok(warnings.every(value => !value.includes('private-fixture')));
      assert.equal(warnings.length, failure && failure !== 'worker' ? 1 : 0);
    } finally { await app.close(); }
  });
}

test('disabled hosted readiness blocks cleanup callbacks and live socket admission', async () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { SHORTS_IPFS_EXPIRING_WRITES: 'true', SHORTS_PRIVATE_INPUT_CLEANUP_ENABLED: 'true',
      SHORTS_SERVICE_ENVIRONMENT: 'test', SHORTS_SERVICE_SECRET: 'ab'.repeat(32) });
    const availability = new ShortsAvailabilityService(); availability.disable();
    let authenticated = 0;
    const transport = { authenticate: async () => { authenticated++; } };
    const context = { switchToHttp: () => ({ getRequest: () => ({}) }) };
    for (const Guard of [ShortsStorageControlGuard, ShortsPrivateInputCleanupControlGuard])
      await assert.rejects(new Guard(transport, availability).canActivate(context), { status: 503 });
    assert.equal(authenticated, 2);
    const sockets = Object.assign(Object.create(ShortsSocketService.prototype), {
      availability, redis: { status: 'ready' }, stopped: false, unavailable: false,
    });
    assert.equal(sockets.healthy(), false);
  } finally { process.env = saved; }
});
