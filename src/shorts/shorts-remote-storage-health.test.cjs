require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ShortsMediaService } = require('./shorts-media.service');
const { ShortsMediaTransferClientService } = require('./shorts-media-transfer-client.service');
const { ShortsService } = require('./shorts.service');
const { verifyServiceRequest, serviceKeys } = require('./shorts-service-protocol');
const { shortsContractPolicy } = require('./shorts-contract-policy');
const { releaseFixture } = require('./shorts-release.fixture.cjs');

for (const network of ['ae_mainnet', 'ae_uat']) test(`${network} readiness uses authenticated media health without API IPFS credentials`, async t => {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  for (const name of Object.keys(process.env)) if (name.startsWith('SHORTS_')) delete process.env[name];
  Object.assign(process.env, { NODE_ENV: 'production', SHORTS_SERVICE_URL: 'https://media.example.org',
    SHORTS_SERVICE_ENVIRONMENT: 'storage-health', SHORTS_SERVICE_SECRET: 'ab'.repeat(32) });
  const { release, artifact } = releaseFixture({ network });
  const chain = { release, artifact, state: { contract: release.contract, sourceHash: release.sourceHash },
    operator: { address: release.operator }, rewardContracts: () => [],
    policy: async () => shortsContractPolicy([release.operator, release.treasury, release.likeFeeAetto, release.treasuryBps], 1),
    read: async method => { assert.equal(method, 'get_config'); return {}; } };
  const client = new ShortsMediaTransferClientService();
  const media = new ShortsMediaService(null, {}, { shared: true, chain }, {}, undefined, undefined, undefined, client);
  const service = new ShortsService(chain, media, { since: 0 }, {});
  t.after(() => media.onModuleDestroy());
  let response = { version: 1, ready: true }, status = 200, target = '/internal/media/storage-health';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://media.example.org' + target);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    verifyServiceRequest(serviceKeys(), 'media', 'POST', target, Buffer.from(options.body), options.headers);
    const request = JSON.parse(options.body);
    assert.deepEqual(request.scope, { network, contract: release.contract });
    assert.equal(request.sourceHash, release.sourceHash);
    return Response.json(response, { status });
  });
  await media.onModuleInit();
  assert.equal((await service.config()).ipfs, true);
  assert.deepEqual(await service.playbackHealth(), { status: 'ready', protocol: 'shorts-playback-v1' });
  for (response of [{ version: 1, ready: false }, { version: 2, ready: true }, { version: 1, ready: 'true' }]) {
    assert.equal((await service.config()).ipfs, false);
    await assert.rejects(service.playbackHealth(), { status: 503 });
  }
  response = { version: 1, ready: true }; status = 503;
  assert.equal(await media.health(), false);
  status = 401;
  assert.equal(await media.health(), false);
  target = '/internal/media/storage-pin'; status = 200;
  const cid = 'b' + 'a'.repeat(58);
  response = { version: 1, cid, pinned: true };
  assert.equal(await media.pinned(cid), true); assert.equal(media.hasPin(cid), true);
  status = 503;
  await assert.rejects(media.pinned(cid)); assert.equal(media.hasPin(cid), true, 'Outages preserve known pins');
  status = 200; response = { version: 1, cid: 'other', pinned: true };
  await assert.rejects(media.pinned(cid));
  response = { version: 1, cid, pinned: false };
  assert.equal(await media.pinned(cid), false); assert.equal(media.hasPin(cid), false);
  const { ShortsHlsReadbackService } = require('./shorts-hls-readback.service');
  assert.equal(new ShortsHlsReadbackService().enabled, true, 'Remote storage always uses streaming readback');
  process.env.SHORTS_STREAM_VERIFY_HLS = 'false';
  assert.equal(new ShortsHlsReadbackService().enabled, true, 'A legacy flag cannot restore direct IPFS access');
  await assert.rejects(media.pins(), /configured media service/);
  await assert.rejects(media.reclamationStorage(new AbortController().signal), /configured media service/);
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Media offline'); });
  assert.equal(await media.health(), false);
  t.mock.method(globalThis, 'fetch', () => assert.fail('Shutdown must not make another request'));
  await media.onModuleDestroy();
  assert.equal(await media.health(), false);
});
