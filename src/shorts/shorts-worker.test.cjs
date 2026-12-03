if (process.env.SHORTS_TEST_REDIS_URL) {
  const redis = new URL(process.env.SHORTS_TEST_REDIS_URL);
  process.env.REDIS_HOST = redis.hostname; process.env.REDIS_PORT = redis.port;
}
const { fixtureValue } = require('./test-support/environment-values.cjs');
const {
  ShortsDirectUploads,
  ShortsOriginalContent,
  ShortsWorkerHttp,
  ShortsApiCoordinator,
  ShortsLifecycle,
  ShortsWorkerBackpressure,
  ShortsUploadBudget,
  ShortsMediaAdmission,
  ShortsMetadata,
  ShortsUploads,
  ShortsWorkers,
  ShortsWorkerAuthority,
  ShortsStreamingOutbox,
  ShortsProcessingCapacity,
} = require('./testing/schema-migrations.cjs');
const { directUploadPart } = require('./testing/direct-upload.cjs');
const { releaseFixture } = require('./shorts-release.fixture.cjs');
const { ShortsLifecycleJobsService } = require('./shorts-lifecycle-jobs.service');
const { ShortsHostedHostingService } = require('./shorts-hosted-hosting.service');
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { mkdtemp, writeFile, readFile, rm, readdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { execFileSync, fork } = require('node:child_process');
const { once } = require('node:events');
const { DataSource } = require('typeorm');
const { NestFactory } = require('@nestjs/core');
const { Module, Global, UnauthorizedException } = require('@nestjs/common');
const { S3Client, CreateBucketCommand, PutBucketVersioningCommand, ListObjectVersionsCommand, ListObjectsV2Command, DeleteObjectsCommand, DeleteBucketCommand } = require('@aws-sdk/client-s3');
const { workerConfig, workerFixture } = require('./testing/standalone-ingest.cjs');
const { ShortsPackageService } = require('./shorts-package.service');
const { ShortsMetadataService } = require('./shorts-metadata.service');
const { ShortsMetadataModule } = require('./shorts-metadata.module');
const { ShortsSharedUploadsModule } = require('./shorts-shared-uploads.module');
const { ShortsPrivateMediaService } = require('./shorts-private-media.service');
const { ShortsRecordsService } = require('./shorts-records.service');
const { ShortsController } = require('./shorts.controller');
const { ShortsService } = require('./shorts.service');
const { ShortsAuthService } = require('./shorts-auth.service');
const { ShortsAuthGuard } = require('./shorts-auth.guard');
const { ShortsUploadInterceptor } = require('./shorts-upload.interceptor');
const { ShortsHostedUploadsService: ShortsUploadsService } = require('./shorts-hosted-uploads.service');
const { ShortsHostedUploadsService } = require('./shorts-hosted-uploads.service');
const { ShortsUploadPolicyService } = require('./shorts-upload-policy.service');
const { ShortsStoreService } = require('./shorts-store.service');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('worker startup rejects wrong networks, bypasses and unnecessary credentials', {
  skip: !process.env.SHORTS_TEST_INGEST_ROOT && 'requires the built ingest worker (SHORTS_TEST_INGEST_ROOT)',
}, async t => {
  const shortsWorkerConfig = workerConfig();
  const dir = await mkdtemp(join(tmpdir(), 'shorts-worker-config-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'deployment.json');
  const manifest = releaseFixture({ sourceHash: hash('contract') }).release;
  await writeFile(path, JSON.stringify(manifest));
  const env = { ENABLE_SHORTS: 'true', AE_NETWORK_ID: 'ae_uat', SHORTS_TESTNET_MVP: '1', SHORTS_DEPLOYMENT_JSON: JSON.stringify(manifest) };
  assert.equal((await shortsWorkerConfig(env)).scope.contract, manifest.contract);
  for (const override of [{ AE_NETWORK_ID: 'ae_mainnet' }, { ENABLE_SHORTS: 'false' }, { SHORTS_DEMO_AUTO_APPROVE: '1' },
    { SHORTS_DEMO_CONNECTED_WALLET: '1' }, { SHORTS_OPERATOR_KEY_FILE: '/forbidden/signer' }, { SHORTS_IPFS_TOKEN_FILE: '/forbidden/ipfs' },
    { SHORTS_STREAM_KEY_FILE: '/forbidden/stream' }, { SHORTS_WORKER_LEASE_MS: '0' }, { SHORTS_WORKER_TMP_DIR: 'relative' },
    { SHORTS_WORKER_MIN_FREE_BYTES: '0' }, { SHORTS_WORKER_MIN_FREE_BYTES: '1e9' },
    { SHORTS_WORKER_MIN_FREE_INODES: '127' }, { SHORTS_WORKER_MAX_USED_PERCENT: '100' }]) await assert.rejects(shortsWorkerConfig({ ...env, ...override }));
});

test('local UnixFS package identity matches actual offline Kubo for chunks and file ordering', { skip: !process.env.SHORTS_TEST_KUBO_API }, async () => {
  const endpoint = new URL(process.env.SHORTS_TEST_KUBO_API); assert.equal(endpoint.hostname, '127.0.0.1');
  const service = new ShortsPackageService();
  for (const bytes of [5, 262144, 262145, 1048600]) {
    const files = [{ name: 'video.mp4', data: Buffer.alloc(bytes, 42) }, { name: 'poster.jpg', data: Buffer.from('owned-poster') }, { name: 'manifest.json', data: Buffer.from('{}') }];
    const form = new FormData(); for (const file of files) form.append('file', new Blob([file.data]), file.name);
    const response = await fetch(`${endpoint.href}/add?wrap-with-directory=true&cid-version=1&raw-leaves=true&chunker=size-262144&pin=false&only-hash=true`, { method: 'POST', body: form });
    assert.equal(response.status, 200); const cid = (await response.text()).trim().split('\n').map(JSON.parse).at(-1).Hash;
    assert.equal(await service.cid(files), cid); assert.equal(await service.cid([...files].reverse()), cid);
  }
});

test(`hosted original-file HTTP uploads survive a killed media worker and publish only through the approved API path`, {
  skip: !process.env.SHORTS_TEST_PG_URL || !process.env.SHORTS_TEST_S3_ENDPOINT ||
    (!process.env.SHORTS_TEST_INGEST_ROOT && 'requires the built ingest worker (SHORTS_TEST_INGEST_ROOT)'),
  timeout: process.env.SHORTS_TEST_CLEANUP_MEDIA === '1' ? 600000 : 120000,
}, async t => {
  const cleanupMedia = process.env.SHORTS_TEST_CLEANUP_MEDIA === '1';
  if (cleanupMedia) {
    assert.ok(process.env.SHORTS_TEST_KUBO_API, 'Cleanup media integration requires offline Kubo');
    assert.equal(process.env.SHORTS_TEST_MINIO_STS, '1');
    assert.ok(process.env.SHORTS_TEST_STREAMING_REPO, 'Build the local streaming checkout first');
  }
  const dir = await mkdtemp(join(tmpdir(), 'shorts-worker-flow-')); const saved = { ...process.env };
  const url = new URL(process.env.SHORTS_TEST_PG_URL); assert.equal(url.hostname, '127.0.0.1');
  const endpoint = new URL(process.env.SHORTS_TEST_S3_ENDPOINT); assert.equal(endpoint.hostname, '127.0.0.1');
  const schema = `shorts_worker_${randomUUID().replaceAll('-', '')}`;
  const admin = new DataSource({ type: 'postgres', url: url.href }); await admin.initialize(); await admin.query(`CREATE SCHEMA ${schema}`);
  const options = { type: 'postgres', host: url.hostname, port: Number(url.port), username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password), database: url.pathname.slice(1), schema, extra: { options: `-c search_path=${schema}`, max: 8 }, synchronize: false,
    migrations: [ShortsMetadata, ShortsLifecycle, ShortsUploads, ShortsWorkers, ShortsWorkerAuthority, ShortsStreamingOutbox, ShortsProcessingCapacity, ShortsWorkerBackpressure, ShortsUploadBudget, ShortsMediaAdmission, ShortsDirectUploads, ShortsOriginalContent, ShortsWorkerHttp] };
  const a = new DataSource(options), b = new DataSource(options); await a.initialize(); await b.initialize(); await a.runMigrations({ transaction: 'all' });
  if (cleanupMedia) await require('./testing/private-input-cleanup-media.cjs').migrate(a);
  await a.transaction(db => new ShortsApiCoordinator().up(db));
  const scope = { network: 'ae_uat', contract: releaseFixture().release.contract }, sourceHash = hash('test-contract');
  const metadata = new ShortsMetadataService(a); await metadata.initialize(scope, sourceHash);
  const bucket = `shorts-worker-${randomUUID()}`, credentials = { accessKeyId: process.env.SHORTS_TEST_S3_ACCESS_KEY, secretAccessKey: process.env.SHORTS_TEST_S3_SECRET_KEY };
  const raw = new S3Client({ endpoint: endpoint.origin, region: 'us-east-1', forcePathStyle: true, credentials, requestChecksumCalculation: 'WHEN_REQUIRED' });
  await raw.send(new CreateBucketCommand({ Bucket: bucket }));
  if (cleanupMedia) await raw.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: 'Enabled' } }));
  await writeFile(join(dir, 's3.json'), JSON.stringify(credentials), { mode: 0o600 });
  await writeFile(join(dir, 'keys.json'), JSON.stringify({ activeKeyId: 'key1', keys: { key1: randomBytes(32).toString('hex') } }), { mode: 0o600 });
  await writeFile(join(dir, 'deployment.json'), JSON.stringify(releaseFixture({ ...scope, sourceHash }).release));
  const net = require('node:net');
  const reserve = async () => { const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
    const port = socket.address().port; await new Promise(resolve => socket.close(resolve)); return port; };
  const transferPort = await reserve(), apiPort = await reserve();
  const mediaOrigin = await require('./testing/unified-media-origin.cjs').unifiedMediaOrigin(t, {
    storage: endpoint.origin, transfer: `http://127.0.0.1:${transferPort}` });
  const serviceAuthority = { SHORTS_SERVICE_ENVIRONMENT: 'worker-' + randomUUID(), SHORTS_SERVICE_SECRET: randomBytes(32).toString('hex') };
  Object.assign(process.env, { NODE_ENV: 'test', ENABLE_SHORTS: 'true', AE_NETWORK_ID: 'ae_uat', SHORTS_TESTNET_MVP: '1', SHORTS_DEMO_AUTO_APPROVE: '0', SHORTS_DEMO_CONNECTED_WALLET: '0',
    ...serviceAuthority, SHORTS_MEDIA_TRANSFER_RESCAN: 'true', SHORTS_MEDIA_TRANSFER_PREVIEW: 'true',
    SHORTS_SERVICE_URL: mediaOrigin, SHORTS_PRIVATE_S3_ALLOW_LOOPBACK: '1', SHORTS_PRIVATE_S3_REGION: 'us-east-1', SHORTS_PRIVATE_S3_BUCKET: bucket,
    SHORTS_DEPLOYMENT_JSON: fixtureValue(join(dir, 'deployment.json')), SHORTS_WORKER_LEASE_MS: '1200', SHORTS_TEST_SCHEMA: schema, SHORTS_WORKER_TMP_DIR: dir, SHORTS_WORKER_MAX_USED_PERCENT: '99' });
  for (const key of ['SHORTS_OPERATOR_KEY_JSON', 'SHORTS_IPFS_API', 'SHORTS_IPFS_TOKEN', 'SHORTS_STREAM_KEY', 'SHORTS_DATA_DIR']) delete process.env[key];
  const apps = [], children = [], ownedPins = new Set();
  const scannerToken = randomBytes(32).toString('hex');
  const scanner = require('node:http').createServer(async (req, res) => {
    assert.equal(req.url, '/inspect'); assert.equal(req.headers.authorization, 'Bearer ' + scannerToken);
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const sha256 = hash(Buffer.concat(chunks)), labels = [{ topic: 'Art', score: 0.9 }];
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ sourceSha256: sha256, status: 'no_flags',
      policy: 'visual-review-v1', evidenceHash: hash('owned evidence'), duration: 2.2, reason: 'Owned fixture response', sampling: 'owned fixture',
      frameCount: 5, maxNsfwScore: 0, labels, humanReviewRequired: true,
      models: { safety: { repository: 'fixture', revision: 'a'.repeat(40) }, topics: { repository: 'fixture', revision: 'b'.repeat(40) } },
      frames: [0,0.5,1,1.5,2].map(at => ({ at, sha256, nsfwScore: 0, labels })) }));
  });
  scanner.listen(0, '127.0.0.1'); await once(scanner, 'listening');
  t.after(async () => { scanner.closeAllConnections(); await new Promise(resolve => scanner.close(resolve)); });
  const mediaEnv = { ...process.env, SHORTS_IPFS_API: process.env.SHORTS_TEST_KUBO_API, SHORTS_PRIVATE_S3_ENDPOINT: endpoint.origin, SHORTS_PRIVATE_S3_UPLOAD_ENDPOINT: mediaOrigin,
    SHORTS_MODERATION_URL: `http://127.0.0.1:${scanner.address().port}`, SHORTS_MODERATION_TOKEN: scannerToken,
    SHORTS_PRIVATE_S3_CREDENTIALS_JSON: fixtureValue(join(dir, 's3.json')), SHORTS_PRIVATE_ENCRYPTION_KEYS_JSON: fixtureValue(join(dir, 'keys.json')),
    SHORTS_LOCAL_REDIS_URL: `redis://127.0.0.1:${process.env.SHORTS_TEST_SERVICE_REDIS_PORT || new URL(process.env.SHORTS_TEST_REDIS_URL).port}/1`,
    SUPERHERO_API_URL: `http://127.0.0.1:${apiPort}` };
  for (const key of Object.keys(mediaEnv)) if (/^(DB_|REDIS_)/.test(key) ||
    ['SHORTS_TEST_PG_URL','SHORTS_WORKER_DB_CREDENTIALS_JSON','SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON','DATABASE_URL','SHORTS_SERVICE_URL'].includes(key)) delete mediaEnv[key];
  t.after(async () => {
    const pinErrors = [];
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    for (const app of apps) await app.close();
    for (const cid of ownedPins) {
      try {
        const response = await fetch(`${process.env.SHORTS_TEST_KUBO_API}/pin/rm?arg=${cid}`, { method: 'POST', signal: AbortSignal.timeout(10000) });
        await response.body?.cancel();
      } catch (error) { pinErrors.push(error); }
    }
    await a.destroy(); await b.destroy(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.destroy();
    if (cleanupMedia) {
      // Remove explicit fixture versions; ordinary DELETE only creates a marker.
      for (;;) {
        const listed = await raw.send(new ListObjectVersionsCommand({ Bucket: bucket }));
        const versions = [...listed.Versions || [], ...listed.DeleteMarkers || []];
        if (!versions.length) break;
        const removed = await raw.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: versions.map(object => ({ Key: object.Key, VersionId: object.VersionId })) } }));
        assert.equal(removed.Errors?.length || 0, 0);
      }
    } else {
      const listed = await raw.send(new ListObjectsV2Command({ Bucket: bucket }));
      if (listed.Contents?.length) await raw.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: listed.Contents.map(object => ({ Key: object.Key })) } }));
    }
    await raw.send(new DeleteBucketCommand({ Bucket: bucket })); raw.destroy(); process.env = saved; await rm(dir, { recursive: true, force: true });
    if (pinErrors.length) throw new AggregateError(pinErrors, 'Owned pin cleanup failed; SQL and private fixtures were removed');
  });
  const transfer = fork(join(__dirname, 'testing/media-transfer.cjs'), [], { execArgv: [],
    env: { ...mediaEnv, SHORTS_MEDIA_TRANSFER_PORT: String(transferPort) }, stdio: ['ignore','pipe','pipe','ipc'] });
  children.push(transfer); let transferOutput = '';
  for (const stream of [transfer.stdout, transfer.stderr]) stream.on('data', bytes => { transferOutput = (transferOutput + bytes).slice(-12000); });
  await Promise.race([once(transfer, 'message'), once(transfer, 'exit').then(() => { throw new Error('Transfer failed: ' + transferOutput); })]);
  async function api(db, port = 0) {
    const chain = { release: releaseFixture({ ...scope, sourceHash }).release, state: { ...scope, sourceHash, shorts: [] }, address: value => value,
      policy: async () => ({ maxVideoBytes: 100000000 }), serial: () => assert.fail('Hosted uploads cannot wait on chain mutations') };
    const records = new ShortsRecordsService(chain, new ShortsMetadataService(db));
    class DatabaseModule {} Global()(DatabaseModule); Module({ providers: [{ provide: DataSource, useValue: db }], exports: [DataSource] })(DatabaseModule);
    const app = await NestFactory.create({ module: class ApiTestModule {}, imports: [DatabaseModule, ShortsSharedUploadsModule, ShortsMetadataModule, require('./shorts-worker-api.module').ShortsWorkerApiModule], controllers: [ShortsController], providers: [
      ShortsAuthGuard, ShortsUploadInterceptor, { provide: ShortsRecordsService, useValue: records }, ShortsStoreService,
      { provide: ShortsUploadsService, useClass: ShortsHostedUploadsService },
      { provide: ShortsUploadPolicyService, useValue: new ShortsUploadPolicyService({ maxOriginalBytes: 100000000 }) },
      { provide: ShortsService, useValue: { chain } },
      { provide: ShortsAuthService, useValue: { authenticate: async auth => { if (!['Bearer creator', 'Bearer another'].includes(auth)) throw new UnauthorizedException(); return auth === 'Bearer creator' ? 'ak_creator' : 'ak_another'; } } },
    ] }, { logger: false, abortOnError: false, rawBody: true, bodyParser: false });
    app.use((req, res, next) => { if (req.url.startsWith('/api/shorts/internal/')) req.url = req.url.slice(4); next(); });
    app.useBodyParser('json', { limit: '2mb', inflate: false });
    apps.push(app); await app.listen(port, '127.0.0.1');
    assert.equal(app.get(ShortsStoreService).shared, true); assert.throws(() => app.get(ShortsStoreService).db, /unavailable in the hosted API/);
    return { app, base: await app.getUrl(), records };
  }
  const apiA = await api(a, apiPort), apiB = await api(b);
  const path = join(dir, 'input.mp4'); execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', cleanupMedia ? 'testsrc2=s=1080x1920:r=60' : 'testsrc2=s=180x320:r=60',
    ...(cleanupMedia ? ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-c:a', 'aac', '-ac', '2'] : []),
    '-t', '2.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path]);
  const video = await readFile(path);
  const request = { title: 'Owned synthetic short', topic: 'Art', rights: true, bytes: video.length, sha256: hash(video), details: { language: 'und' } };
  const response = await fetch(apiA.base + '/shorts/uploads', { method: 'POST', headers: { Authorization: 'Bearer creator', 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
  assert.equal(response.status, 201); const upload = await response.json();
  const json = async (api, path, body, token) => {
    const response = await fetch(api.base + '/shorts' + path, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  for (let offset = 0, index = 0; offset < video.length; offset += 1048576, index++)
    assert.equal((await directUploadPart(json, apiB, upload.id, index, video.subarray(offset, offset + 1048576), 'creator')).status, 201);
  const finish = await fetch(apiA.base + `/shorts/uploads/${upload.id}/finish`, { method: 'POST', headers: { Authorization: 'Bearer creator' } }); assert.equal(finish.status, 202);
  assert.equal((await finish.json()).status, 'queued');
  assert.equal((await fetch(apiB.base + `/shorts/uploads/${upload.id}`, { headers: { Authorization: 'Bearer another' } })).status, 404);
  function child(paused, jobId = upload.id) {
    const workerEnv = { ...mediaEnv, SHORTS_TEST_UPLOAD_ID: jobId, SHORTS_TEST_PAUSE_ENCODING: paused ? '1' : '0' };
    const process = fork(workerFixture(), [], { execArgv: [],
      env: workerEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.push(process); const messages = []; let errors = ''; process.on('message', message => messages.push(message)); process.stderr.on('data', data => { errors += data; }); process.stdout.resume();
    return { process, async wait(type) { for (let i = 0; i < (cleanupMedia ? 3600 : 600); i++) { const message = messages.find(message => message.type === type); if (message) return message;
      if (type === 'result') {
        // Creator upload status deliberately excludes internal replacement jobs.
        const job = jobId === upload.id ? await metadata.getJob(scope, 'ak_creator', jobId)
          : (await a.query('SELECT status,attempts,fence FROM shorts_ingestion WHERE network=$1 AND contract=$2 AND id=$3', [scope.network, scope.contract, jobId]))[0];
        if (['ready', 'failed'].includes(job?.status)) return job;
      }
      if (process.exitCode !== null || process.signalCode !== null) throw new Error(`Worker exited: ${errors}`); await new Promise(resolve => setTimeout(resolve, 50)); } throw new Error(`Timed out waiting for worker ${type}: ${errors}`); } };
  }
  const first = child(true); await first.wait('encoding'); const leased = await metadata.getJob(scope, 'ak_creator', upload.id); assert.equal(leased.status, 'processing');
  first.process.kill('SIGKILL'); await once(first.process, 'exit');
  await new Promise(resolve => setTimeout(resolve, 1300));
  const second = child(false); const outcome = await second.wait('result'); assert.equal(outcome.status, 'ready'); assert.equal(outcome.attempts, 2); assert.equal(outcome.fence, '2');
  if (second.process.exitCode === null) { second.process.kill('SIGTERM'); await once(second.process, 'exit'); }
  const ready = await fetch(apiB.base + `/shorts/uploads/${upload.id}`, { headers: { Authorization: 'Bearer creator' } }); const status = await ready.json();
  assert.equal(status.status, 'ready'); assert.equal(status.video.moderation, 'pending'); assert.equal(JSON.stringify(status).includes('privateMedia'), false); assert.equal(JSON.stringify(status).includes(bucket), false);
  const stored = (await metadata.get(scope, upload.id)).record;
  assert.equal(stored.privateMedia.fence, '2'); assert.ok(Object.values(stored.privateMedia.files).every(ref => ref.key.includes(`/attempt/2/`)));
  assert.equal(stored.publication, undefined);
  const privateMedia = apiB.app.get(ShortsPrivateMediaService);
  {
    assert.equal(stored.original.sha256, hash(video)); assert.equal(stored.bytes, video.length);
    assert.equal(stored.privateMedia.source.processingProfile, 'original-h264-v1');
    await privateMedia.withOriginal(scope, stored, async file => {
      assert.deepEqual(await readFile(file.path), video);
      assert.equal(await new ShortsPackageService().originalCid(file), stored.cid);
    });
  }
  assert.ok((await privateMedia.file(scope, stored, 'video.mp4')).length > 0);
  const staleRecord = structuredClone(stored); staleRecord.privateMedia.fence = '1';
  staleRecord.derivatives.generation.fence = '1';
  await assert.rejects(metadata.complete(scope, { id: leased.id, fence: leased.fence, leaseToken: leased.leaseToken }, staleRecord), { status: 409 });
  // Original-format validation rejects an inconsistent source/fence before the immutable-row guard.
  await assert.rejects(metadata.change(scope, upload.id, current => { current.privateMedia.fence = '1'; }), { status: 400 });
  const snapshot = await metadata.get(scope, upload.id);
  const changedSource = structuredClone(snapshot.record);
  changedSource.privateMedia.source.sha256 = '0'.repeat(64);
  await assert.rejects(metadata.replace(scope, changedSource, snapshot.revision), { status: 400 });
  assert.deepEqual((await metadata.get(scope, upload.id)).record.privateMedia, stored.privateMedia);
  const publisher = new ShortsService({ ...apiB.records.chain, read: () => assert.fail('Pending content cannot reach a chain call') }, {}, {}, {}, {}, {}, {}, apiB.records);
  await assert.rejects(publisher.publish('ak_creator', upload.id), { status: 403 });
  assert.equal((await metadata.get(scope, upload.id)).record.moderation, 'pending');
  if (process.env.SHORTS_TEST_KUBO_API) {
    for (const cid of [stored.cid, stored.derivatives?.cid, stored.derivatives?.assetsCid]) if (cid) ownedPins.add(cid);
    const { ShortsMediaService } = require('./shorts-media.service');
    const media = new ShortsMediaService(undefined, privateMedia, apiB.records, { acquire: async () => ({ signal: new AbortController().signal, release: async () => {} }) }, apiB.app.get(require('./shorts-scratch.service').ShortsScratchService));
    t.after(() => media.onModuleDestroy());
    const preview = async record => {
      const location = await media.previewRedirect(record, new AbortController().signal);
      assert.match(location, /^\/_shorts_review_preview\/primary\/[a-f0-9]{64}$/);
      const response = await fetch(mediaOrigin + '/internal/media/review-previews/' + location.split('/').at(-1));
      assert.equal(response.status, 200); return Buffer.from(await response.arrayBuffer());
    };
    const previewBytes = await privateMedia.file(scope, stored, 'video.mp4');
    assert.deepEqual(await preview(stored), previewBytes);
    assert.equal((await media.rescan(stored)).sourceSha256, hash(video));
    await metadata.change(scope, upload.id, current => { current.moderation = 'approved'; });
    let publication, job; let admissions = 0;
    const approvedPublisher = new ShortsService({ ...apiB.records.chain,
      read: async method => method === 'has_liked' ? false : publication,
      write: async () => assert.fail('Hosted API must not sign'),
    }, media, { counters: () => ({ views: 0 }) }, {}, {}, {}, { enqueue() {} }, apiB.records, {
      async capacity() { return true; },
      async enqueue(id, creator) { assert.equal(id, upload.id); assert.equal(creator, 'ak_creator'); admissions++; job = { status: 'queued' }; },
      async status() { return job; },
    });
    const pending = await approvedPublisher.publish('ak_creator', upload.id);
    assert.equal(admissions, 0); assert.equal(pending.publicationRequest, 'preparing');
    const hosting = new ShortsHostedHostingService(approvedPublisher.chain, media, approvedPublisher, apiB.records, new ShortsLifecycleJobsService(b));
    await hosting.reconcile(); await hosting.onModuleDestroy();
    assert.equal(admissions, 1); assert.equal(pending.publicationPending, true); assert.equal(pending.publicationStatus, 'draft');
    publication = { creator: stored.creator, cid: stored.cid, size: stored.bytes, likes: 0n };
    assert.equal((await approvedPublisher.publication('ak_creator', upload.id)).publicationStatus, 'draft');
    // Chain submission/verification is exercised by the separate restricted-publisher suite.
    job.status = 'confirmed';
    const published = await approvedPublisher.publication('ak_creator', upload.id);
    assert.equal(published.status, 'active'); assert.equal(published.privateMedia, undefined);
    await assert.rejects(media.retrieve(stored, 'video.mp4'), /configured media service/);
    assert.deepEqual(await preview(stored), previewBytes);
    await approvedPublisher.publish('ak_creator', upload.id); assert.equal(admissions, 1);
    {
      const response = await fetch(`${process.env.SHORTS_TEST_KUBO_API}/cat?arg=${stored.cid}`, { method: 'POST' });
      assert.equal(response.status, 200); assert.deepEqual(Buffer.from(await response.arrayBuffer()), video);
      assert.equal(publication.cid, stored.cid); assert.equal(publication.size, video.length);
      const publishedRecord = (await metadata.get(scope, upload.id)).record;
      assert.equal(publishedRecord.publication, 'published');
      media.privateMedia = undefined;
      assert.equal((await media.rescan(publishedRecord)).sourceSha256, hash(video));
      assert.deepEqual(await preview(publishedRecord), previewBytes);
      if (cleanupMedia) await require('./testing/private-input-cleanup-media.cjs').exercise({
        t, owner: a, scope, sourceHash, schema, dir, raw, bucket, credentials, endpoint: endpoint.origin,
        api: apiB.app, shorts: approvedPublisher, media, record: publishedRecord, video, ownedPins, startWorker: jobId => child(false, jobId),
      });
    }
  }

});
