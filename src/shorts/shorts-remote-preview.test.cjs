require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createHash } = require('node:crypto');
const { NestFactory } = require('@nestjs/core');
const { UnauthorizedException, ForbiddenException } = require('@nestjs/common');
const { ShortsController } = require('./shorts.controller');
const { ShortsAuthService } = require('./shorts-auth.service');
const { ShortsAuthGuard } = require('./shorts-auth.guard');
const { ShortsUploadInterceptor } = require('./shorts-upload.interceptor');
const { ShortsService } = require('./shorts.service');
const { ShortsMediaService } = require('./shorts-media.service');
const { ShortsMediaTransferClientService } = require('./shorts-media-transfer-client.service');
const { previewProof } = require('./shorts-transfer-protocol');
const { serviceKeys, serviceProofKey, verifyServiceRequest } = require('./shorts-service-protocol');
const { originalRecord } = require('./testing/original-record.cjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('normal authenticated HTTP previews use media for private, published and withdrawn videos', async t => {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  for (const key of Object.keys(process.env)) if (key.startsWith('SHORTS_')) delete process.env[key];
  Object.assign(process.env, { NODE_ENV: 'test', SHORTS_SERVICE_ENVIRONMENT: 'preview-test', SHORTS_SERVICE_SECRET: 'ab'.repeat(32) });
  const bytes = Buffer.from('verified private preview bytes'), ticket = 'c'.repeat(64);
  const short = originalRecord('review-video', { creator: 'creator', publication: 'unpublished' });
  Object.assign(short.files.find(file => file.name === 'video.mp4'), { bytes: bytes.length, sha256: hash(bytes) });
  short.privateMedia = { fence: short.derivatives.generation.fence, source: { processingProfile: short.derivatives.profile, bytes: short.bytes, sha256: short.original.sha256 }, files: { 'video.mp4': { key: 'private', keyId: 'active', bytes: bytes.length, sha256: hash(bytes) } } };
  let calls = 0, requests = [], mode = 'ok', getStarted, getClosed;
  const upstream = createServer(async (req, res) => {
    calls++;
    if (req.method === 'POST') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      verifyServiceRequest(serviceKeys(), 'media', req.method, req.url, body, req.headers);
      const request = JSON.parse(body); requests.push(request);
      assert.equal(req.url, '/internal/media/review-preview');
      const receipt = { node: 'primary', ticket, bytes: bytes.length, sha256: hash(bytes), expires: Date.now() + 9000 };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ version: 1, receipt, proof: previewProof(serviceProofKey('transfer'), body.toString(), receipt) }));
      return;
    }
    assert.equal(req.url, '/internal/media/review-previews/' + ticket);
    verifyServiceRequest(serviceKeys(), 'media', 'GET', req.url, Buffer.alloc(0), req.headers);
    for (const header of ['authorization', 'cookie', 'origin', 'x-shorts-signature']) assert.equal(req.headers[header], undefined);
    if (mode === 'stall') { res.once('close', () => getClosed()); getStarted(); return; }
    if (mode === 'redirect') { res.writeHead(302, { Location: '/must-not-follow' }); res.end(); return; }
    res.setHeader('Content-Type', mode === 'type' ? 'text/html' : 'video/mp4');
    const payload = mode === 'hash' ? Buffer.alloc(bytes.length) : mode === 'short' ? bytes.subarray(1) : bytes;
    res.setHeader('Content-Length', payload.length);
    res.end(payload);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); }));
  process.env.SHORTS_SERVICE_URL = `http://127.0.0.1:${upstream.address().port}`;
  for (const value of [undefined, 'false', 'true']) {
    for (const key of ['SHORTS_MEDIA_TRANSFER_PREVIEW', 'SHORTS_MEDIA_TRANSFER_RESCAN', 'SHORTS_MEDIA_TRANSFER_RESTAGING']) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    const client = new ShortsMediaTransferClientService();
    assert.equal(client.previewEnabled, true); assert.equal(client.rescanEnabled, true); assert.equal(client.restagingEnabled, true);
  }
  const client = new ShortsMediaTransferClientService();
  const chain = { release: { network: 'ae_mainnet', contract: 'ct_test' }, state: { contract: 'ct_test', sourceHash: 'd'.repeat(64) } };
  let acquired = 0, released = 0;
  const media = new ShortsMediaService(null, { file: () => assert.fail('direct private-storage read') }, { shared: true, chain }, {
    acquire: async () => { acquired++; return { signal: new AbortController().signal, release: async () => { released++; } }; },
  }, undefined, undefined, undefined, client);
  const auth = {
    authenticate: async token => { if (!['Bearer creator', 'Bearer outsider', 'Bearer operator'].includes(token)) throw new UnauthorizedException(); return token.slice(7); },
    operator: async token => { if (token !== 'Bearer operator') throw new ForbiddenException(); return 'operator'; },
  };
  const app = await NestFactory.create({ module: class PreviewTestModule {}, controllers: [ShortsController], providers: [
    ShortsAuthGuard, ShortsUploadInterceptor,
    { provide: ShortsAuthService, useValue: auth },
    { provide: ShortsService, useValue: { item: async () => short, media } },
  ] }, { logger: false });
  await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); await media.onModuleDestroy(); });
  const url = await app.getUrl() + '/shorts/review-media/review-video';
  for (const publication of ['unpublished', 'published', 'withdrawn']) {
    short.publication = publication;
    if (publication !== 'unpublished') delete short.privateMedia;
    for (const gateway of [undefined, 'internal-redirect-v1']) {
      const response = await fetch(url, { headers: { Authorization: 'Bearer creator', Cookie: 'private-fixture', Origin: 'https://web.example', ...(gateway ? { 'x-shorts-review-gateway': gateway } : {}) } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-accel-redirect'), null);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
      assert.equal(requests.at(-1).source, publication === 'unpublished' ? 'private' : 'pinned');
      assert.equal(acquired, released);
    }
  }
  for (const [token, status] of [['invalid', 401], ['outsider', 403]]) {
    const before = calls;
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, status); await response.arrayBuffer(); assert.equal(calls, before);
  }
  for (mode of ['hash', 'short', 'type', 'redirect']) {
    const response = await fetch(url, { headers: { Authorization: 'Bearer operator' } });
    assert.ok(response.status >= 500, mode); await response.arrayBuffer(); assert.equal(acquired, released);
  }
  mode = 'stall';
  const started = new Promise(resolve => { getStarted = resolve; });
  const closed = new Promise(resolve => { getClosed = resolve; });
  const controller = new AbortController();
  const pending = fetch(url, { headers: { Authorization: 'Bearer creator' }, signal: controller.signal });
  const rejected = assert.rejects(pending);
  await started; controller.abort(); await rejected; await closed;
  for (let i = 0; released !== acquired && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(released, acquired, 'Disconnect releases transfer capacity');
});
