require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { randomUUID, randomBytes } = require('node:crypto');
const { mkdtemp, rm, readFile, readdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { ShortsServiceTransport } = require('./shorts-service-transport');
const { ShortsRemoteObjectsService } = require('./shorts-remote-objects.service');
const { releaseFixture } = require('./shorts-release.fixture.cjs');

test('API storage crosses authenticated HTTP with scoped encrypted writes and verified bounded reads', {
  skip: !process.env.SHORTS_TEST_SERVICE_REDIS_PORT || !process.env.SHORTS_TEST_INGEST_ROOT, timeout: 30000,
}, async t => {
  const { Module } = require(join(process.env.SHORTS_TEST_INGEST_ROOT, 'node_modules/@nestjs/common'));
  const { NestFactory } = require(join(process.env.SHORTS_TEST_INGEST_ROOT, 'node_modules/@nestjs/core'));
  const media = name => require(join(process.env.SHORTS_TEST_INGEST_ROOT, 'dist/shorts', name));
  const { ShortsObjectApiController } = media('shorts-object-api.controller');
  const { ShortsServiceTransport: MediaTransport } = media('shorts-service-transport');
  const { ShortsPrivateObjectsService, SHORTS_PRIVATE_OBJECT_CONFIG } = media('shorts-private-objects.service');
  const { SHORTS_TRANSFER_CONFIG } = media('shorts-transfer.config');
  const { ShortsScratchService } = media('shorts-scratch.service');
  const saved = { ...process.env }, dir = await mkdtemp(join(tmpdir(), 'shorts-object-http-'));
  const release = releaseFixture().release, scope = { network: release.network, contract: release.contract };
  Object.assign(process.env, { AE_NETWORK_ID: release.network, SHORTS_DEPLOYMENT_JSON: JSON.stringify(release), NODE_ENV: 'test' });
  delete process.env.SHORTS_PRIVATE_S3_CREDENTIALS_JSON; delete process.env.SHORTS_PRIVATE_ENCRYPTION_KEYS_JSON;
  delete process.env.PROFILE_MEDIA_STORAGE_CONTRACT;
  const stored = new Map(); let corrupt = false;
  const s3 = createServer(async (req, res) => {
    const key = req.url.split('?')[0];
    if (req.method === 'PUT') {
      const parts = []; for await (const part of req) parts.push(part);
      if (stored.has(key)) { res.statusCode = 412; res.end(); return; }
      stored.set(key, Buffer.concat(parts)); res.end(); return;
    }
    const bytes = stored.get(key);
    if (!bytes) { res.statusCode = 404; res.end(); return; }
    const result = Buffer.from(bytes); if (corrupt) result[result.length - 1] ^= 1;
    res.setHeader('Content-Length', result.length); res.end(result);
  });
  await new Promise(resolve => s3.listen(0, '127.0.0.1', resolve));
  const storage = { endpoint: `http://127.0.0.1:${s3.address().port}`, uploadEndpoint: 'https://media.example.com', region: 'us-east-1',
    bucket: 'private-test', prefix: 'quarantine', forcePathStyle: true, credentials: { accessKeyId: 'test', secretAccessKey: 'test-secret' },
    activeKeyId: 'v1', keys: { v1: randomBytes(32) } };
  const objects = new ShortsPrivateObjectsService(storage);
  const keys = { environment: randomUUID(), id: 'v1', secret: randomBytes(32).toString('hex') };
  const redis = { host: '127.0.0.1', port: Number(process.env.SHORTS_TEST_SERVICE_REDIS_PORT) };
  const receiver = new MediaTransport({ keys, audience: 'media', origin: 'http://127.0.0.1', redis });
  const scratch = { directory: dir, reserve: async () => ({ signal: new AbortController().signal, release() {} }) };
  class StorageHttpTestModule {}
  Module({ controllers: [ShortsObjectApiController], providers: [
    { provide: MediaTransport, useValue: receiver }, { provide: ShortsPrivateObjectsService, useValue: objects },
    { provide: SHORTS_PRIVATE_OBJECT_CONFIG, useValue: storage }, { provide: SHORTS_TRANSFER_CONFIG, useValue: { release } },
    { provide: ShortsScratchService, useValue: scratch },
  ] })(StorageHttpTestModule);
  const app = await NestFactory.create(StorageHttpTestModule, { logger: false, rawBody: true, bodyParser: false });
  app.useBodyParser('json', { limit: '2mb', inflate: false }); await app.listen(0, '127.0.0.1');
  const transport = new ShortsServiceTransport({ keys, audience: 'api', origin: await app.getUrl(), redis: { ...redis, db: 1 } });
  await transport.onModuleInit(); const remote = new ShortsRemoteObjectsService(transport);
  t.after(async () => { process.env = saved; transport.onModuleDestroy(); await app.close(); s3.closeAllConnections();
    await new Promise(resolve => s3.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  await remote.onModuleInit();
  assert.equal(Object.hasOwn(remote, 'config'), false); // no S3 credential or encryption ring on the API adapter
  const plaintext = Buffer.from('private upload only media can encrypt');
  const ref = await remote.put(scope, 'upload', 'part/0', plaintext);
  assert.deepEqual(await remote.put(scope, 'upload', 'part/0', plaintext), ref);
  assert.equal(stored.size, 1); assert.equal([...stored.values()][0].includes(plaintext), false);
  assert.deepEqual(await remote.get(scope, ref), plaintext);
  const path = join(dir, 'download'); await remote.getToFile(scope, ref, path);
  assert.deepEqual(await readFile(path), plaintext); await rm(path);
  const direct = remote.directReference(scope, 'upload', 0, plaintext.length, ref.sha256);
  assert.deepEqual(direct, objects.directReference(scope, 'upload', 0, plaintext.length, ref.sha256));
  assert.deepEqual(await remote.directEncryption(scope, direct, 'ab'.repeat(12)), objects.directEncryption(scope, direct, 'ab'.repeat(12)));
  const signed = await remote.directUrl(scope, direct, '00'.repeat(32), Date.now() + 60000);
  assert.match(JSON.stringify(signed), /https:\/\/media.example.com/);
  const target = '/internal/media/objects/v1/operations';
  for (const badScope of [{ network: scope.network }, { ...scope, contract: 'ct_other' }, { ...scope, network: 'ae_mainnet' }])
    await assert.rejects(transport.request(target, { scope: badScope, operation: 'capabilities', args: [] }), { status: 400 });
  await assert.rejects(transport.request(target, { scope, operation: 'delete-bucket', args: [] }), { status: 400 });
  assert.throws(() => remote.putPlanned(scope, ref, Buffer.alloc(1048577)), { status: 400 });
  const body = Buffer.from(JSON.stringify({ scope, operation: 'capabilities', args: [] }));
  const headers = { 'content-type': 'application/json', ...transport.headers('POST', target, body) };
  for (const expected of [200, 401]) {
    const result = await fetch(transport.config.origin + target, { method: 'POST', headers, body });
    assert.equal(result.status, expected); await result.body.cancel();
  }
  corrupt = true;
  await assert.rejects(remote.getToFile(scope, ref, path));
  assert.deepEqual(await readdir(dir), []); // failed and aborted reads leave no plaintext behind
});
