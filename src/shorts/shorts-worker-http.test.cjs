require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DataSource } = require('typeorm');
const migrations = require('./testing/schema-migrations.cjs');
const { workerRole } = require('./testing/worker-role.cjs');
const { workerRecord } = require('./testing/original-record.cjs');
const { ShortsMetadataService } = require('./shorts-metadata.service');

for (const boundary of ['shorts_media_worker', 'shorts_api_coordinator'])
test(`${boundary} receipts preserve claims and completion under retries and competing callers`, {
  skip: !process.env.SHORTS_TEST_PG_URL, timeout: 60000,
}, async t => {
  const url = new URL(process.env.SHORTS_TEST_PG_URL);
  assert.equal(url.hostname, '127.0.0.1');
  const schema = 'shorts_http_' + randomUUID().replaceAll('-', '');
  const admin = await new DataSource({ type: 'postgres', url: url.href }).initialize();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const options = { type: 'postgres', url: url.href, schema, extra: { options: `-c search_path=${schema}`, max: 4 } };
  const owner = await new DataSource(options).initialize(); let identity, worker, app, mediaTransport;
  const saved = { ...process.env };
  t.after(async () => {
    await app?.close(); mediaTransport?.onModuleDestroy(); process.env = saved;
    await worker?.destroy(); await owner.destroy(); await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await identity?.dispose(); await admin.destroy();
  });
  await owner.transaction(async manager => {
    for (const name of ['ShortsMetadata', 'ShortsWorkers', 'ShortsWorkerAuthority', 'ShortsProcessingCapacity',
      'ShortsWorkerBackpressure', 'ShortsOriginalContent', 'ShortsWorkerHttp', 'ShortsApiCoordinator', 'ShortsViewerIngestion']) await new migrations[name]().up(manager);
  });
  const scope = { network: 'ae_uat', contract: require('./shorts-release.fixture.cjs').releaseFixture().release.contract }, sourceHash = 'a'.repeat(64);
  const metadata = new ShortsMetadataService(owner); await metadata.initialize(scope, sourceHash);
  identity = await workerRole(admin, { url: url.href, schema, scope });
  worker = await new DataSource({ ...options, url: identity.url }).initialize();
  const connection = boundary === 'shorts_api_coordinator' ? owner : worker;
  const rpc = async (action, data = {}) => (await connection.query(`SELECT ${boundary}($1,$2::jsonb) result`,
    [action, JSON.stringify({ ...scope, sourceHash, ...data })]))[0].result;
  const operation = (action, data = {}) => ({ operationId: randomUUID(), action, data: { ...scope, sourceHash, ...data } });
  const call = request => rpc('operation', request);
  assert.equal((await rpc('verify')).httpOperationsVersion, 1);
  if (boundary === 'shorts_api_coordinator') {
    assert.equal((await rpc('verify')).apiCoordinatorVersion, 1);
    assert.equal((await owner.query('SELECT count(*)::int n FROM shorts_worker_principals WHERE role_name=current_user'))[0].n, 0);
    await assert.rejects(worker.query('SELECT shorts_api_coordinator($1,$2::jsonb)', ['verify', JSON.stringify({ ...scope, sourceHash })]), { code: 'SH401' });
    for (const data of [{ network: 'ae_mainnet' }, { contract: 'ct_wrong' }, { sourceHash: 'b'.repeat(64) }])
      await assert.rejects(rpc('verify', data), { code: 'SH401' });
    const [{ prosecdef }] = await owner.query("SELECT prosecdef FROM pg_proc WHERE oid='shorts_api_coordinator(text,jsonb)'::regprocedure");
    assert.equal(prosecdef, false);
  }
  await assert.rejects(worker.query('SELECT * FROM shorts_worker_operations'), { code: '42501' });
  const input = id => {
    const key = `shorts-private-v1/${sourceHash}/${id}/source-manifest/key1/${sourceHash}`;
    return { processingProfile: 'original-h264-v1', objectKey: key, manifest: { key, keyId: 'key1', bytes: 100, sha256: sourceHash },
      bytes: 1234, sha256: sourceHash, title: 'Owned clip', topic: 'Art', details: {} };
  };
  for (const id of ['one', 'two']) await metadata.enqueue(scope, id, 'ak_creator', input(id));
  const request = operation('claim', { leaseMs: 120000, mediaProtocol: 2 });
  const [first, retry] = await Promise.all([call(request), call(request)]);
  assert.deepEqual(retry, first);
  assert.equal((await owner.query("SELECT count(*)::int n FROM shorts_ingestion WHERE status='processing'"))[0].n, 1);
  await assert.rejects(call({ ...request, data: { ...request.data, leaseMs: 1000 } }), { code: 'SH409' });
  const job = { ...first, fence: String(first.fence), leaseToken: first.lease_token };
  const complete = operation('complete', { id: job.id, fence: job.fence, leaseToken: job.leaseToken, record: workerRecord(job) });
  complete.data.record.safety = require('./testing/visual-evidence.cjs').visualEvidence(complete.data.record, 'blocked');
  const finished = await call(complete);
  assert.equal(finished.record.safety.status, 'blocked');
  assert.equal(finished.record.moderation, 'pending');
  assert.equal(require('./shorts-automatic-review').applyAutomaticApproval(structuredClone(finished.record)), true);
  assert.deepEqual(await call(complete), finished);
  assert.equal((await rpc('operation-status', { operationId: complete.operationId, data: { ...scope, sourceHash } })).completed, true);
  await assert.rejects(call(request), { code: 'SH409' });
  const next = operation('claim', { leaseMs: 120000, mediaProtocol: 2 });
  const second = await call(next);
  assert.notEqual(second.id, first.id);
  await owner.query("UPDATE shorts_ingestion SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [second.id]);
  await assert.rejects(call(next), { code: 'SH409' });
  await assert.rejects(call(operation('publish', {})), { code: 'SH400' });
  await assert.rejects(call(operation('complete', { id: second.id, fence: String(second.fence), leaseToken: second.lease_token, record: workerRecord({ ...second, fence: String(second.fence) }) })), { code: 'SH409' });

  if (boundary === 'shorts_api_coordinator' && process.env.SHORTS_TEST_SERVICE_REDIS_PORT && process.env.SHORTS_TEST_INGEST_ROOT) {
    const { NestFactory } = require('@nestjs/core');
    const { Module, ServiceUnavailableException } = require('@nestjs/common');
    const { ShortsApiCoordinator, ShortsWorkerApiController } = require('./shorts-worker-api.module');
    const { ShortsServiceTransport } = require('./shorts-service-transport');
    const { releaseFixture } = require('./shorts-release.fixture.cjs');
    const { ShortsWorkerRepositoryService } = require(require('node:path').join(process.env.SHORTS_TEST_INGEST_ROOT, 'dist/shorts/shorts-worker-repository.service'));
    Object.assign(process.env, {
      NODE_ENV: 'test', AE_NETWORK_ID: 'ae_uat',
      SHORTS_DEPLOYMENT_JSON: JSON.stringify(releaseFixture({ ...scope, sourceHash }).release),
    });
    const coordinator = new ShortsApiCoordinator(owner);
    const keys = { environment: 'http-' + randomUUID(), id: 'v1', secret: 'ab'.repeat(32) };
    const redis = { host: '127.0.0.1', port: Number(process.env.SHORTS_TEST_SERVICE_REDIS_PORT) };
    const apiTransport = new ShortsServiceTransport({ keys, audience: 'api', origin: 'http://127.0.0.1', redis });
    class WorkerHttpTestModule {}
    Module({ controllers: [ShortsWorkerApiController], providers: [
      { provide: ShortsApiCoordinator, useValue: coordinator },
      { provide: ShortsServiceTransport, useValue: apiTransport },
    ] })(WorkerHttpTestModule);
    app = await NestFactory.create(WorkerHttpTestModule, { logger: false, rawBody: true });
    app.setGlobalPrefix('api'); await app.listen(0, '127.0.0.1');
    mediaTransport = new ShortsServiceTransport({ keys, audience: 'media', origin: await app.getUrl(), redis: { ...redis, db: 1 } });
    await mediaTransport.onModuleInit();
    const repository = new ShortsWorkerRepositoryService(mediaTransport, { scope, sourceHash, leaseMs: 120000 });
    await repository.verifyRuntime(scope, sourceHash);
    const requestMethod = mediaTransport.request.bind(mediaTransport);
    const dropped = new Set();
    mediaTransport.request = async (target, body, signal) => {
      const result = await requestMethod(target, body, signal);
      if (['claim', 'complete'].includes(body.action) && !dropped.has(body.action)) {
        dropped.add(body.action); throw new ServiceUnavailableException('Simulated lost response');
      }
      return result;
    };
    const claimed = await repository.claim(scope);
    assert.equal(claimed.id, second.id);
    const done = await repository.complete(scope, { id: claimed.id, fence: claimed.fence, leaseToken: claimed.leaseToken }, workerRecord(claimed));
    assert.equal(done.record.id, claimed.id);
    assert.deepEqual([...dropped].sort(), ['claim', 'complete']);
    assert.equal(await mediaTransport.redis.hlen(`shorts-worker-rpc:${keys.environment}`), 0);
    mediaTransport.request = requestMethod;
    await metadata.enqueue(scope, 'restart', 'ak_creator', input('restart'));
    const restartJob = await repository.claim(scope);
    const restartClaim = { id: restartJob.id, fence: restartJob.fence, leaseToken: restartJob.leaseToken };
    // An entirely lost heartbeat response remains journaled. A new fenced
    // attempt can resolve it without retaining a poisoned per-job slot.
    mediaTransport.request = async (target, body, signal) => {
      const result = await requestMethod(target, body, signal);
      if (body.action === 'heartbeat') throw new ServiceUnavailableException('Lost heartbeat');
      return result;
    };
    await assert.rejects(repository.heartbeat(scope, restartClaim), { status: 503 });
    mediaTransport.request = requestMethod;
    await repository.defer(scope, restartClaim);
    await owner.query("UPDATE shorts_ingestion SET updated_at=clock_timestamp()-interval '6 seconds' WHERE id=$1", [restartClaim.id]);
    const newAttempt = await repository.claim(scope);
    assert.notEqual(newAttempt.fence, restartJob.fence);
    const newClaim = { id: newAttempt.id, fence: newAttempt.fence, leaseToken: newAttempt.leaseToken };
    assert.equal(await repository.heartbeat(scope, newClaim), true);
    assert.equal(await mediaTransport.redis.hlen(`shorts-worker-rpc:${keys.environment}`), 0);
    // Recovery of a dead encoder observes receipts; it cannot renew that
    // encoder or claim a fresh job for it. Missing receipts stay missing.
    const journalKey = `shorts-worker-rpc:${keys.environment}`;
    const orphanHeartbeat = operation('heartbeat', { ...newClaim, leaseMs: 120000 });
    const orphanClaim = operation('claim', { leaseMs: 120000, mediaProtocol: 2 });
    for (const pending of [orphanHeartbeat, orphanClaim]) await mediaTransport.redis.hset(journalKey,
      pending.operationId, JSON.stringify({ instance: 'dead', request: pending }));
    const leaseBefore = (await owner.query('SELECT lease_until FROM shorts_ingestion WHERE id=$1', [newAttempt.id]))[0].lease_until;
    const restarted = new ShortsWorkerRepositoryService(mediaTransport, { scope, sourceHash, leaseMs: 120000 });
    await restarted.verifyRuntime(scope, sourceHash);
    assert.equal((await owner.query('SELECT lease_until FROM shorts_ingestion WHERE id=$1', [newAttempt.id]))[0].lease_until.getTime(), leaseBefore.getTime());
    assert.equal((await owner.query('SELECT count(*)::int n FROM shorts_worker_operations WHERE operation_id=ANY($1::uuid[])', [[orphanHeartbeat.operationId, orphanClaim.operationId]]))[0].n, 0);
    assert.equal(await mediaTransport.redis.hlen(journalKey), 0);
    await repository.defer(scope, newClaim);
    await owner.query("UPDATE shorts_ingestion SET updated_at=clock_timestamp()-interval '6 seconds' WHERE id=$1", [newClaim.id]);
    const lostClaim = operation('claim', { leaseMs: 120000, mediaProtocol: 2 });
    const lostJob = await call(lostClaim);
    await mediaTransport.redis.hset(journalKey, lostClaim.operationId, JSON.stringify({ instance: 'dead', request: lostClaim }));
    await restarted.verifyRuntime(scope, sourceHash);
    assert.equal((await owner.query('SELECT status FROM shorts_ingestion WHERE id=$1', [lostJob.id]))[0].status, 'queued');
    assert.equal(await mediaTransport.redis.hlen(journalKey), 0);
    await assert.rejects(repository.claim({ ...scope, contract: 'ct_wrong' }), { status: 400 });
    // The media repository has only its HTTP transport and media-local Redis.
    assert.equal(Object.hasOwn(repository, 'db'), false);
  }

  const failed = operation('claim', { leaseMs: 1, mediaProtocol: 2 });
  await assert.rejects(call(failed), { code: 'SH400' });
  assert.equal((await owner.query('SELECT count(*)::int n FROM shorts_worker_operations WHERE operation_id=$1', [failed.operationId]))[0].n, 0);
});
