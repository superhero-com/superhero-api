const {
  ProfileMedia,
  PostImages,
  ProfileAndPostMediaScreening,
  ProfileAndPostMediaPreferences,
  ProfileMediaCleanup,
} = require('../shorts/testing/schema-migrations.cjs');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, webcrypto } = require('node:crypto');
const { Readable } = require('node:stream');
require('reflect-metadata');
const { DataSource } = require('typeorm');
const { Test } = require('@nestjs/testing');
const { Module, Global, ValidationPipe } = require('@nestjs/common');
const { AccountMemory } = require('@aeternity/aepp-sdk');
const request = require('supertest');
const sharp = require('sharp');
const { ProfileMediaModule } = require('./profile-media.module');
const { ProfileMediaChain } = require('./profile-media-chain.service');
const profileImageHash = bytes => require('node:crypto').createHash('sha256').update(bytes).digest('hex');
const { ProfileMediaAuth } = require('./profile-media-auth.service');
const {ProfileMediaRemote}=require('./profile-media-remote.service');
const { ProfileMediaDatabase } = require('./profile-media-database.service');
const { ProfileMediaUploads, PROFILE_MEDIA_OBJECTS } = require('./profile-media-uploads.service');
const { ProfileMediaCoordinator } = require('./profile-media-coordinator.service');
const { imageReference, profileImageReference } = require('./image-reference');
const { verifyAeAddressSignature } = require('../profile/services/profile-signature.util');
const { PROFILE_MEDIA_CONFIG, viewerOrigins } = require('./profile-media.config');
const { ShortsPrivateObjectsService } = require('../shorts/shorts-private-objects.service');

const url = process.env.PROFILE_MEDIA_TEST_DATABASE_URL;
const alice = AccountMemory.generate(), bob = AccountMemory.generate();
const config = { enabled: true, maxStoredBytes: 268435456, postUploadsPerDay: 100, scope: 'profile-media-test', network: 'ae_uat', contract: 'ct_test',
  origin: 'https://profiles.example', publicUrl: 'https://profiles.example/profile-images' };
let source, app, worker, db, schema, png, token, otherToken, getCount = 0;
const assets = new Map(), links = new Map(), writes = new Map(), encrypted = new Map();
let settled = false;
const chain = { providerAddress: alice.address, ensureProviders: async () => ({}),
  links: async (address) => links.get(address) || {}, nonce: async () => 0,
  message: (...args) => new ProfileMediaChain({enabled:false}).message(...args),
  submit: async (address, role, nonce, cid, signature, journal) => {
    assert.ok(!cid || !cid.includes(':'), 'Deployed AddressLink values cannot contain colons');
    assert.ok(verifyAeAddressSignature(address, cid ? `link:${address}:${role}:${cid}:${nonce}` : `unlink:${address}:${role}:${nonce}`, signature));
    const hash = `th_${randomBytes(12).toString('hex')}`;
    await journal('tx_test', hash); writes.set(hash, { address, role, cid });
  }, expired: async () => false, rebroadcast: async () => {},
  transaction: async (hash) => {
    if (!settled) return 'pending';
    const row = writes.get(hash);
    links.set(row.address, { ...links.get(row.address), [row.role]: row.cid });
    return 'confirmed';
  } };
// Simulate the signed transfer peer. No input bytes are passed by the API.
const storage = new ProfileMediaRemote(config,{
  config:{origin:'https://shorts.example'},
  async request(target,body){
    assert.equal(target,'/internal/media/profile-images/v1');
    assert.equal(body.storageContract,config.contract);
    const ticket='b'.repeat(64);
    if(body.operation==='health')return {version:1,ready:true,imagePolicy:'still-image-v1'};
    if(body.operation==='prepare'){
      const {job}=body;
      assert.ok(job.parts.every(p=>!p.iv && !p.checksum && p.key.includes('profile-'+job.id)));
      const bytes=Buffer.concat(await Promise.all(job.parts.map(p=>objects.get({network:config.network,contract:config.contract},p))));
      if(profileImageHash(bytes)!==job.sha256||bytes.toString('ascii',0,4)==='<svg')
        throw new (require('@nestjs/common').BadRequestException)();
      const cid='bafy'+profileImageHash(job.address+job.role+job.sha256).slice(0,55).replace(/[0189]/g,'a');
      const files=['image.webp','thumb.webp','manifest.json'].map(name=>({name,bytes:100,sha256:profileImageHash(name)}));
      return {version:1,cid,files,ticket,screening:{policy:'still-image-v1',status:'no_flags'}};
    }
    if(body.operation==='discard')return {version:1,discarded:true};
    if(body.operation==='pin'){
      assert.equal(body.ticket,ticket);
      const [row]=await db.query('SELECT ready FROM profile_media_assets WHERE scope=$1 AND cid=$2',[config.scope,body.cid]);
      assert.equal(row.ready,false);
      assets.set(body.cid,true);
      return {version:1,cid:body.cid,verified:true};
    }
    assert.equal(body.operation,'delivery');
    assert.equal(body.clearedPolicy,'still-image-v1');
    assert.ok(assets.get(body.cid));
    assert.ok(['image.webp','thumb.webp'].includes(body.file.name));
    return {version:1,keyId:'development',ticket};
  },
});
const objects = new ShortsPrivateObjectsService({ endpoint: 'https://internal.example.com', uploadEndpoint: 'https://uploads.example.com',
  region: 'us-east-1', bucket: 'private-images', prefix: 'private', forcePathStyle: true,
  credentials: { accessKeyId: 'only-test', secretAccessKey: 'not-a-real-credential' },
  activeKeyId: 'v1', keys: { v1: randomBytes(32) } });
objects.client.send = async command => {
  const bytes = encrypted.get(command.input.Key);
  if (!bytes) throw new Error('Object missing');
  if (command.constructor.name === 'HeadObjectCommand') return { ContentLength: bytes.length, ChecksumSHA256: Buffer.from(profileImageHash(bytes), 'hex').toString('base64') };
  assert.equal(command.constructor.name, 'GetObjectCommand'); getCount++;
  return { ContentLength: bytes.length, Body: Readable.from([bytes]) };
};
before(async () => {
  if (!url) return;
  const parsed = new URL(url);
  assert.equal(parsed.hostname, '127.0.0.1'); assert.match(parsed.pathname, /_test$/);
  schema = `profile_media_${randomBytes(6).toString('hex')}`;
  source = new DataSource({ type: 'postgres', url, extra: { options: `-c search_path=${schema}` } });
  await source.initialize(); await source.query(`CREATE SCHEMA ${schema}`);
  const runner = source.createQueryRunner(); await runner.connect();
  await new ProfileMedia().up(runner);
  await new ProfileMediaCleanup().up(runner);
  await new PostImages().up(runner);
  await new ProfileAndPostMediaScreening().up(runner);
  await new ProfileAndPostMediaPreferences().up(runner);
  await runner.release();
  class TestDatabaseModule {}
  Global()(TestDatabaseModule);
  Module({ providers: [{ provide: DataSource, useValue: source }], exports: [DataSource] })(TestDatabaseModule);
  const module = await Test.createTestingModule({ imports: [TestDatabaseModule, ProfileMediaModule] })
    .overrideProvider(PROFILE_MEDIA_CONFIG).useValue(config)
    .overrideProvider(ProfileMediaChain).useValue(chain)
    .overrideProvider(ProfileMediaRemote).useValue(storage)
    .overrideProvider(PROFILE_MEDIA_OBJECTS).useValue(objects).compile();
  app = module.createNestApplication(); app.setGlobalPrefix('api',{exclude:['profile-images/health','profile-images/images/:cid/:file']});
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
  await app.init();
  db = app.get(ProfileMediaDatabase);
  worker = app.get(ProfileMediaCoordinator);
  png = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#08ab99' } }).png().toBuffer();
});
after(async () => { if (app) await app.close(); objects.onModuleDestroy(); if (source) { await source.query(`DROP SCHEMA ${schema} CASCADE`); await source.destroy(); } });
const api = () => request(app.getHttpServer());
const images = api;
const path = '/api/profile-media';
test('article cover inspection rejects stale screening and mismatched file or wallet receipts', async () => {
  const cid = 'bafy' + 'c'.repeat(55);
  const files = ['image.webp', 'thumb.webp'].map(name => ({
    name, bytes: 128, sha256: profileImageHash(name),
  }));
  const receipt = {
    version: 1, cid, files, owner: alice.address,
    screening: { policy: 'still-image-v1', status: 'no_flags' },
  };
  for (const bad of [
    { owner: bob.address }, { cid: 'bafy' + 'd'.repeat(55) },
    { files: files.slice().reverse() }, { files: [files[0], { ...files[1], bytes: 49153 }] },
    { files: [{ ...files[0], sha256: '' }, files[1]] },
    { screening: undefined }, { screening: { policy: 'old', status: 'no_flags' } },
  ]) {
    const remote = new ProfileMediaRemote(config, {
      request: async () => ({ ...receipt, ...bad }),
    });
    await assert.rejects(remote.articleCover(cid, [alice.address]));
  }
});
const post = (route, data, session = token) => api().post(`${path}${route}`).set('Authorization', `Bearer ${session}`).send(data);
async function login(wallet) {
  const challenge = await api().post(`${path}/auth/challenge`).send({ address: wallet.address }).expect(201);
  const signature = Buffer.from(await wallet.signMessage(challenge.body.message)).toString('hex');
  const verified = await api().post(`${path}/auth/verify`).send({ id: challenge.body.id, signature }).expect(201);
  await api().post(`${path}/auth/verify`).send({ id: challenge.body.id, signature }).expect(401);
  return verified.body.token;
}
async function upload(input, role = 'avatar', session = token, declaredHash = profileImageHash(input)) {
  const created = await post('/uploads', { role, bytes: input.length, sha256: declaredHash }, session).expect(201);
  const id = created.body.id;
  await api().get(`${path}/uploads/${id}`).set('Authorization', `Bearer ${otherToken}`).expect(404);
  await post(`/uploads/${id}/finish`, {}, session).expect(400);
  for (let index = 0; index < Math.ceil(input.length / created.body.partSize); index++) {
    const part = input.subarray(index * created.body.partSize, (index + 1) * created.body.partSize);
    const route = `/uploads/${id}/parts/${index}`;
    const prepared = await post(`${route}/prepare`, { sha256: profileImageHash(part) }, session).expect(201);
    const descriptor = prepared.body;
    const key = await webcrypto.subtle.importKey('raw', Buffer.from(descriptor.key, 'hex'), 'AES-GCM', false, ['encrypt']);
    const cipher = Buffer.from(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv: Buffer.from(descriptor.iv, 'hex'), additionalData: Buffer.from(descriptor.aad, 'base64'), tagLength: 128 }, key, part));
    const body = Buffer.concat([Buffer.from('SHPRIV02'), Buffer.from(descriptor.iv, 'hex'), cipher.subarray(-16), cipher.subarray(0, -16)]);
    const permission = await post(`${route}/authorize`, { checksum: profileImageHash(body) }, session).expect(201);
    const destination = new URL(permission.body.url);
    assert.equal(destination.origin, 'https://uploads.example.com');
    assert.equal(permission.body.headers.Authorization, undefined);
    assert.equal(permission.body.headers['if-none-match'], '*');
    await post(`${route}/complete`, {}, session).expect(400);
    encrypted.set(decodeURIComponent(destination.pathname.replace('/private-images/', '')), body);
    await post(`${route}/complete`, {}, session).expect(201);
    await post(`${route}/complete`, {}, session).expect(201);
  }
  await post(`/uploads/${id}/finish`, {}, session).expect(201);
  return id;
}
const status = id => api().get(`${path}/uploads/${id}`).set('Authorization', `Bearer ${token}`).expect(200);

test('API sends references only and redirects to Shorts after wallet confirmation', { skip: !url }, async () => {
  token = await login(alice); otherToken = await login(bob);
  await api().post(`${path}/upload/avatar`).set('Authorization', `Bearer ${token}`).attach('file', png, 'avatar.png').expect(404);
  await api().post(`${path}/uploads`).set('Authorization', `Bearer ${token}`).attach('file', png, 'avatar.png').expect(400);
  const id = await upload(png);
  assert.equal(getCount, 0, 'API never downloads image blobs');
  assert.equal((await status(id)).body.status, 'queued');
  await worker.process();
  const completed = (await status(id)).body;
  assert.equal(completed.status, 'ready'); assert.equal(getCount, 1);
  const cid = completed.cid;
  await api().get(`${path}/images/${cid}/image.webp`).expect(404);
  await images().get(`/profile-images/images/${cid}/image.webp`).expect(404);
  await post('/claim', { role: 'avatar', cid }, otherToken).expect(400);
  const claim = await post('/claim', { role: 'avatar', cid }).expect(201);
  const wrong = Buffer.from(await bob.signMessage(claim.body.message)).toString('hex');
  await post('/submit', { id: claim.body.id, signature: wrong }).expect(400);
  const signature = Buffer.from(await alice.signMessage(claim.body.message)).toString('hex');
  const write = await post('/submit', { id: claim.body.id, signature }).expect(201);
  assert.equal(write.body.status, 'submitted');
  await post('/submit', { id: claim.body.id, signature }).expect(201);
  assert.equal(writes.size, 1, 'retry must not sign a second transaction');
  await api().get(`${path}/writes/${claim.body.id}`).set('Authorization', `Bearer ${otherToken}`).expect(404);
  settled = true;
  const confirmed = await api().get(`${path}/writes/${claim.body.id}`).set('Authorization', `Bearer ${token}`).expect(200);
  assert.equal(confirmed.body.status, 'confirmed');
  const batch = await api().get(`${path}/batch`).query({ addresses: alice.address }).expect(200);
  assert.equal(batch.body[0].avatar_cid, cid);
  assert.equal(batch.body[0].avatar_ref, imageReference(cid));
  assert.equal(batch.body[0].avatar_preview_ref, imageReference(cid,true));
  assert.equal(links.get(alice.address).avatar,profileImageReference(cid));
  assert.equal(batch.body[0].avatarurl, `${config.publicUrl}/images/${cid}/image.webp`);
  const image = await images().get(`/profile-images/images/${cid}/image.webp`).expect(302);
  assert.equal(image.headers.location, 'https://shorts.example/profile-images/development/'+'b'.repeat(64));
  assert.equal(image.headers['cache-control'],'private, no-store');
  await api().get('/profile-images/health').expect(200,{ready:true});
  await images().get(`/profile-images/images/${cid}/manifest.json`).expect(404);
  await api().post(`${path}/reports`).expect(404);
  const remove = await post('/claim', { role: 'avatar', cid: null }).expect(201);
  assert.match(remove.body.message, /^unlink:/);
});

test('multi-part source resumes after a worker lease expires; invalid bytes never become claimable', { skip: !url }, async () => {
  const input = await sharp(randomBytes(1024 * 512 * 3), { raw: { width: 1024, height: 512, channels: 3 } }).png().toBuffer();
  const id = await upload(input, 'cover');
  await db.query("UPDATE profile_media_uploads SET state='processing',lease_until=now()-interval '1 second',attempts=1 WHERE id=$1", [id]);
  await worker.process();
  const complete = (await status(id)).body; assert.equal(complete.status, 'ready');
  assert.ok(assets.has(complete.cid));
  const bad = await upload(Buffer.from('<svg/>'));
  await worker.process(); assert.equal((await status(bad)).body.status, 'failed');
  const mismatch = await upload(png, 'avatar', token, 'a'.repeat(64));
  await worker.process(); await worker.process(); await worker.process();
  assert.equal((await status(mismatch)).body.status, 'failed');
});

test('shared admission and storage reservations are atomic and bounded', { skip: !url }, async () => {
  const auth = app.get(ProfileMediaAuth);
  const outcomes = await Promise.allSettled([auth.acquireUpload(), auth.acquireUpload(), auth.acquireUpload()]);
  assert.equal(outcomes.filter((row) => row.status === 'fulfilled').length, 2);
  for (const row of outcomes) if (row.status === 'fulfilled') await auth.releaseUpload(row.value);
  const lease = await auth.acquireUpload(); await auth.releaseUpload(lease);
  const rates = await Promise.allSettled(Array.from({ length: 5 }, () => auth.rate('test-rate', 2, 60)));
  assert.equal(rates.filter((row) => row.status === 'fulfilled').length, 2);
  const oldBudget = config.maxStoredBytes; config.maxStoredBytes = 2;
  try { await post('/uploads', { role: 'avatar', bytes: png.length, sha256: profileImageHash(png) }).expect(503); }
  finally { config.maxStoredBytes = oldBudget; }
});

test('post images stop at their own daily limit while avatars still upload', { skip: !url }, async () => {
  await db.query('DELETE FROM profile_media_rates WHERE scope=$1', [config.scope]);
  const create = (role, session) => post('/uploads', { role, bytes: png.length, sha256: profileImageHash(png) }, session);
  const oldLimit = config.postUploadsPerDay; config.postUploadsPerDay = 1;
  try {
    const first = await create('post', token).expect(201);
    const refused = await create('post', otherToken).expect(429);
    assert.match(refused.body.message, /Too many requests/);
    const avatar = await create('avatar', otherToken).expect(201);
    await post(`/uploads/${first.body.id}/cancel`, {}).expect(201);
    await post(`/uploads/${avatar.body.id}/cancel`, {}, otherToken).expect(201);
  } finally { config.postUploadsPerDay = oldLimit; }
});

test('testnet deployment records signed bytes before broadcast and resumes the same deployment', async () => {
  const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
  const { ProfileMediaOperations } = require('./profile-media-operations.module');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'profile-setup-'));
  const previous = { artifact: process.env.PROFILE_MEDIA_DEPLOY_ARTIFACT, journal: process.env.PROFILE_MEDIA_DEPLOY_JOURNAL_FILE };
  const artifact = path.join(directory, 'artifact.json'), journal = path.join(directory, 'journal.json');
  let deployments = 0, rebroadcasts = 0;
  const operations = new ProfileMediaOperations({ config: { enabled: true, network: 'ae_uat' }, providerAddress: alice.address,
    deploy: async (_code, persist) => { deployments++; await persist({ address: 'ct_created', txHash: 'th_created', signedTx: 'tx_same' }); throw new Error('Lost broadcast response'); },
    rebroadcast: async tx => { assert.equal(tx, 'tx_same'); rebroadcasts++; },
  });
  try {
    await fs.writeFile(artifact, JSON.stringify({ bytecode: 'cb_fixture', aci: require('../plugins/address-links/aci/AddressLink.aci.json') }));
    process.env.PROFILE_MEDIA_DEPLOY_ARTIFACT = artifact; process.env.PROFILE_MEDIA_DEPLOY_JOURNAL_FILE = journal;
    await assert.rejects(operations.deploy(), /Lost broadcast/);
    assert.equal((await fs.stat(journal)).mode & 0o777, 0o600);
    const result = await operations.deploy();
    assert.equal(result.address, 'ct_created'); assert.equal(result.signedTx, undefined);
    assert.equal(deployments, 1); assert.equal(rebroadcasts, 1);
    const changed = JSON.parse(await fs.readFile(artifact)); changed.bytecode = 'cb_changed'; await fs.writeFile(artifact, JSON.stringify(changed));
    await assert.rejects(operations.deploy(), /different artifact/); assert.equal(rebroadcasts, 1);
  } finally {
    if (previous.artifact === undefined) delete process.env.PROFILE_MEDIA_DEPLOY_ARTIFACT; else process.env.PROFILE_MEDIA_DEPLOY_ARTIFACT = previous.artifact;
    if (previous.journal === undefined) delete process.env.PROFILE_MEDIA_DEPLOY_JOURNAL_FILE; else process.env.PROFILE_MEDIA_DEPLOY_JOURNAL_FILE = previous.journal;
    await fs.rm(directory, { recursive: true, force: true });
  }
});


test('four direct-uploaded post images preserve aspect ratio, enforce ownership and become durable before publishing', { skip: !url }, async () => {
  await db.query('DELETE FROM profile_media_rates WHERE scope=$1', [config.scope]);
  const challenge = await api().post(`${path}/auth/challenge`).send({address: alice.address, purpose: 'post'}).expect(201);
  assert.match(challenge.body.message, /^Superhero post images\n/);
  assert.match(challenge.body.message, /Publishing a post requires a separate signature/);
  const signed = Buffer.from(await alice.signMessage(challenge.body.message)).toString('hex');
  const verified = await api().post(`${path}/auth/verify`).send({id:challenge.body.id,signature:signed}).expect(201);
  const session = verified.body.token, cids = [];
  for (let i = 0; i < 4; i++) {
    const input = await sharp({create:{width:1200+i*100,height:800,channels:3,background:'#26a576'}}).withExif({ IFD0: { Artist: 'Must be stripped' } }).jpeg().toBuffer();
    const id = await upload(input, 'post', session);
    await worker.process();
    const result = (await status(id)).body;
    assert.equal(result.status,'ready'); cids.push(result.cid);
    await images().get(`/profile-images/images/${result.cid}/image.webp`).expect(302);
    await post('/claim',{role:'avatar',cid:result.cid},session).expect(400);
  }
  await post('/attachments',{cids},otherToken).expect(400);
  await post('/attachments',{cids:[...cids,cids[0]]},session).expect(400);
  await post('/attachments',{cids:[cids[0],cids[0]]},session).expect(400);
  await post('/claim',{role:'post',cid:cids[0]},session).expect(400);
  const result = await post('/attachments',{cids:[...cids].reverse()},session).expect(201);
  assert.deepEqual(result.body.media,[...cids].reverse().map(cid=>imageReference(cid)));
  assert.deepEqual(result.body.previews,[...cids].reverse().map(cid=>imageReference(cid,true)));
  await post('/attachments',{cids},session).expect(201); // Retries are idempotent.
  await db.query("UPDATE profile_media_assets SET created_at=now()-interval '3 days',replaced_at=now()-interval '2 days' WHERE cid=ANY($1)",[cids]);
  const {ProfileMediaRetention}=require('./profile-media-retention.service');
  await new ProfileMediaRetention(db,chain,config).process();
  const rows=await db.query('SELECT ready,last_linked_at,cleanup_requested_at FROM profile_media_assets WHERE cid=ANY($1)',[cids]);
  assert.equal(rows.length,4); assert.ok(rows.every(row=>row.ready && row.last_linked_at && !row.cleanup_requested_at));
});

test('avatar and cover claims sign underscore values and expose colon-based API references', { skip: !url }, async () => {
  for (const role of ['avatar','cover']) {
    const id = await upload(png, role);
    await worker.process();
    const cid = (await status(id)).body.cid;
    const claim = await post('/claim', { role, cid }).expect(201);
    const message = `link:${alice.address}:${role}:ipfs_superhero_images_${cid}:${claim.body.nonce}`;
    assert.equal(claim.body.message, message);
    assert.equal(claim.body.value, profileImageReference(cid));
    assert.equal(claim.body.reference, imageReference(cid));
    const signature = Buffer.from(await alice.signMessage(message)).toString('hex');
    const result = await post('/submit', { id: claim.body.id, signature }).expect(201);
    assert.equal(result.body.status, 'confirmed');
    assert.equal(links.get(alice.address)[role], profileImageReference(cid));
    const [images] = (await api().get(`${path}/batch?addresses=${alice.address}`).expect(200)).body;
    assert.equal(images[role+'_ref'], imageReference(cid));
    assert.equal(images[role+'_preview_ref'], imageReference(cid,true));
  }
});

test('a bare-CID signature prepared before the underscore upgrade is submitted unchanged', { skip: !url }, async () => {
  const id = await upload(png, 'avatar');
  await worker.process();
  const cid = (await status(id)).body.cid;
  const claim = await post('/claim', { role: 'avatar', cid }).expect(201);
  const message = `link:${alice.address}:avatar:${cid}:${claim.body.nonce}`;
  await db.query('UPDATE profile_media_writes SET message=$2 WHERE id=$1', [claim.body.id,message]);
  const signature = Buffer.from(await alice.signMessage(message)).toString('hex');
  const result = await post('/submit', { id: claim.body.id, signature }).expect(201);
  assert.equal(result.body.status, 'confirmed');
  assert.equal(links.get(alice.address).avatar, cid);
});

test('a signature prepared with a namespace unsupported by the identity contract must be reviewed again', { skip: !url }, async () => {
  const id = await upload(png, 'avatar');
  await worker.process();
  const cid = (await status(id)).body.cid;
  const claim = await post('/claim', { role: 'avatar', cid }).expect(201);
  const message = `link:${alice.address}:avatar:${imageReference(cid)}:${claim.body.nonce}`;
  await db.query('UPDATE profile_media_writes SET message=$2 WHERE id=$1', [claim.body.id, message]);
  const signature = Buffer.from(await alice.signMessage(message)).toString('hex');
  const result = await post('/submit', { id: claim.body.id, signature }).expect(409);
  assert.match(result.body.message, /review and sign again/);
  const state = await api().get(`${path}/writes/${claim.body.id}/status?address=${alice.address}`).expect(200);
  assert.equal(state.body.status, 'failed');
});

test('an unreachable image worker fails closed without disabling other API routes', {skip:!url},async()=>{
 const request=storage.transport.request;
 try{
  storage.transport.request=async()=>{throw new Error('offline');};
  storage.lastHealth=undefined;
  await api().get(path+'/config').expect(200,{enabled:false});
  await api().get('/profile-images/health').expect(503);
  await post('/uploads',{role:'avatar',bytes:png.length,sha256:profileImageHash(png)}).expect(503);
 }finally{storage.transport.request=request;storage.lastHealth=undefined;}
});

test('missing provider registration disables the image module without crashing the API', async()=>{
 const {ProfileMediaService}=require('./profile-media.service');
 const config={enabled:true};
 const service=new ProfileMediaService({}, {}, {ensureProviders:async()=>{throw new Error('unregistered');}},config);
 await service.onApplicationBootstrap();
 assert.equal(config.enabled,false);
});

test('existing full images and previews stay private until their current check completes', {skip:!url}, async () => {
  const {ProfileMediaAssets} = require('./profile-media-assets.service');
  const catalog = app.get(ProfileMediaAssets);
  const [old] = await db.query("SELECT * FROM profile_media_assets WHERE role='post' AND ready LIMIT 1");
  const base = '/profile-images/images/' + old.cid;
  const original = storage.transport.request;
  let verdict;
  storage.transport.request = async (route, body) => {
    if (body.operation !== 'screen') return original(route, body);
    assert.equal(body.cid, old.cid);
    assert.equal(body.image.name, 'image.webp');
    assert.equal(body.thumb.name, 'thumb.webp');
    if (!verdict) throw new Error('offline');
    return {version: 1, cid: old.cid, screening: {policy: 'still-image-v1', status: verdict}};
  };
  const screen = storage.transport.request;
  const pending = () => db.query("UPDATE profile_media_assets SET screen_policy='old',screen_status='no_flags',screen_after=NULL WHERE cid=$1",[old.cid]);
  try {
    await pending();
    await images().get(base + '/status').expect(200, {visibility:'pending'});
    await assert.rejects(catalog.screenNext(), /offline/);
    // Expiry allows a retry, but the superseded result cannot clear a newer lease.
    await pending();
    storage.transport.request = async (_route, body) => {
      await db.query('UPDATE profile_media_assets SET screen_lease=NULL WHERE cid=$1',[body.cid]);
      return {version:1, cid:body.cid,screening:{policy:'still-image-v1',status:'no_flags'}};
    };
    await catalog.screenNext();
    await images().get(base + '/status').expect(200, {visibility:'pending'});
    storage.transport.request = screen;
    for (const status of ['review', 'blocked', 'no_flags']) {
      await images().get(base + '/image.webp').expect('Cache-Control', 'private, no-store').expect(404);
      await images().get(base + '/thumb.webp').expect(404);
      await pending();
      await post('/attachments',{cids:[old.cid]}).expect(400);
      verdict = status;
      await worker.screenExisting();
      await images().get(base+'/status').expect(200, {visibility: status === 'no_flags' ? 'visible' : 'hidden'});
    }
    await images().get(base + '/image.webp').expect(302);
    await images().get(base + '/thumb.webp').expect(302);
  } finally { storage.transport.request = original; }
});

test('flagged uploads can be attached but only a signed opt-in can read them', {skip:!url}, async () => {
  await db.query('DELETE FROM profile_media_rates WHERE scope=$1', [config.scope]);
  const original = storage.transport.request, get = global.fetch;
  const id = await upload(png, 'post');
  try {
    storage.transport.request = async (route,body) => {
      if (body.operation === 'delivery') {
        assert.equal(body.viewerPolicy,'still-image-v1');
        return {version:1,keyId:'test',ticket:'b'.repeat(64)};
      }
      const result = await original(route,body);
      if (body.operation === 'prepare') {
        result.screening.status = 'blocked';
        for (const file of result.files) file.bytes = file.name.length;
      }
      return result;
    };
    await worker.process();
    const row = (await status(id)).body;
    assert.equal(row.status,'ready');
    await post('/attachments',{cids:[row.cid]}).expect(201);
    const base = '/profile-images/images/' + row.cid;
    await images().get(base+'/status').expect(200, {visibility:'hidden'});
    const {body} = await post('/auth/challenge',{address:alice.address,purpose:'nsfw'}).expect(201);
    assert.match(body.message, /Your choice is saved until you change it/);
    const proof = {id:body.id,signature:Buffer.from(await alice.signMessage(body.message)).toString('hex')};
    await post('/auth/verify',proof).expect(401);
    const signIn = () => post('/auth/viewer/verify',proof).set('Origin',config.origin);
    const login = await signIn().expect('Cache-Control', 'private, no-store').expect(201);
    const viewer = login.body;
    assert.equal(viewer.showNsfw,false);
    assert.equal(viewer.viewerKey, undefined);
    const cookie = login.headers['set-cookie'][0];
    assert.match(cookie,/HttpOnly; Secure; SameSite=Strict/);
    assert.ok(!cookie.includes(viewer.token));
    const settings = (data, origin = config.origin) =>
      post('/auth/viewer/settings', {address:alice.address,...data})
        .set('Origin',origin).set('Cookie',cookie.split(';')[0]);
    await signIn().expect(401);
    await settings({showNsfw:true},'https://other.example').expect(403);
    await settings({showNsfw:true, address:bob.address}).expect(401);
    await settings({showNsfw:'false'}).expect(400);
    await post('/auth/viewer/settings',{address:alice.address,showNsfw:true},viewer.token)
      .set('Origin',config.origin).expect(401);
    await images().get(base+'/image.webp').set('Authorization','Bearer '+viewer.token).expect(404);
    assert.equal((await settings({showNsfw:true}).expect(201)).body.showNsfw,true);
    const restored = await settings({}).expect(201);
    assert.equal(restored.body.showNsfw,true);
    assert.equal(restored.headers['set-cookie'],undefined);
    await post('/attachments',{cids:[row.cid]},viewer.token).expect(401);
    // A linked profile stays intact. Only the reference returned to each viewer changes.
    const profile = async session => {
      const req = api().get(path+'/batch').query({addresses:alice.address});
      if (session) req.set('Authorization','Bearer '+session);
      return (await req.expect('Cache-Control','private, no-store').expect(200)).body[0];
    };
    const before = await profile();
    assert.ok(before.avatar_cid && before.cover_cid);
    await db.query("UPDATE profile_media_assets SET screen_status='review' WHERE scope=$1 AND cid=ANY($2::text[])",
      [config.scope,[before.avatar_cid,before.cover_cid]]);
    for (const session of [undefined, token]) {
      const hidden = await profile(session);
      assert.equal(hidden.avatar_cid,null);
      assert.equal(hidden.cover_cid,null);
    }
    assert.deepEqual(await profile(viewer.token),before);
    await db.query("UPDATE profile_media_assets SET screen_policy='outdated' WHERE scope=$1 AND cid=$2",
      [config.scope,before.avatar_cid]);
    assert.equal((await profile(viewer.token)).avatar_cid,null);
    await images().get('/profile-images/images/'+before.avatar_cid+'/thumb.webp')
      .set('Authorization','Bearer '+viewer.token).expect(404);
    for (const name of ['image.webp','thumb.webp']) {
      global.fetch = async () => new Response(name,{headers:{'content-length':String(name.length)}});
      await images().get(base+'/'+name).expect(404);
      await images().get(base+'/'+name).set('Authorization','Bearer '+token).expect(404);
      const res = await images().get(base+'/'+name).set('Authorization','Bearer '+viewer.token)
        .expect('Cache-Control','private, no-store').expect(200);
      assert.equal(res.headers.location,undefined);
      assert.equal(res.body.toString(),name);
    }
    const logout = await post('/auth/viewer/logout',{},viewer.token)
      .set('Origin',config.origin).set('Cookie',cookie.split(';')[0]).expect(201);
    assert.match(logout.headers['set-cookie'][0], /Expires=Thu, 01 Jan 1970/);
    await settings({}).expect(401);
    await settings({}).expect(401);
    assert.equal((await profile(viewer.token)).cover_cid,null);
    await images().get(base+'/image.webp').set('Authorization','Bearer '+viewer.token).expect(404);
  } finally { storage.transport.request = original; global.fetch = get; }
});

test('viewer routes respect the wallet site and deployment allowlists', () => {
  const media = {...config, origins: [config.origin, 'https://preview.example']};
  assert.deepEqual(viewerOrigins(media, true), media.origins);
  assert.deepEqual(viewerOrigins(media, [config.origin,'https://other.example']), [config.origin]);
  assert.deepEqual(viewerOrigins(media, ['https://other.example']), []);
  assert.deepEqual(viewerOrigins({enabled:false}, true), []);
});

test('preferences follow the wallet across logins and opt-out revokes every viewer', {skip:!url}, async () => {
  await db.query('DELETE FROM profile_media_rates WHERE scope=$1', [config.scope]);
  const signIn = async wallet => {
    const {body} = await post('/auth/challenge',{address:wallet.address,purpose:'nsfw'}).expect(201);
    const signature = Buffer.from(await wallet.signMessage(body.message)).toString('hex');
    const login = await post('/auth/viewer/verify',{id:body.id,signature}).set('Origin',config.origin).expect(201);
    const session = login.body;
    return {
      ...session,
      change: showNsfw => post('/auth/viewer/settings',{address:wallet.address, showNsfw})
        .set('Cookie',login.headers['set-cookie'][0].split(';')[0]).set('Origin',config.origin),
    };
  };
  const auth = app.get(ProfileMediaAuth);
  const first = await signIn(alice);
  await first.change(true).expect(201);
  assert.ok(first.expiresAt > Date.now()+1800000);
  await db.query("UPDATE profile_media_auth SET expires_at=now()+interval '5 minutes' WHERE scope=$1 AND id=$2",
    [config.scope, 'settings:'+auth.hash(first.token)]);
  const refresh = await first.change().expect(201);
  assert.ok(refresh.body.expiresAt > Date.now()+1800000);
  assert.match(refresh.headers['set-cookie'][0], /HttpOnly; Secure; SameSite=Strict/);
  const next = await signIn(alice);
  const other = await signIn(bob);
  assert.equal(next.showNsfw,true);
  assert.equal(other.showNsfw,false);
  assert.equal(await auth.viewerActive(auth.hash(other.token)),false);
  assert.equal(await auth.viewerActive(auth.hash(first.token)),true);
  await next.change(false).expect(201);
  assert.equal(await auth.viewerActive(auth.hash(first.token)),false);
  assert.equal(await auth.viewerActive(auth.hash(next.token)),false);
  assert.equal((await signIn(alice)).showNsfw,false);
  await other.change(true).expect(201);
  await post('/auth/viewer/logout',{},other.token).set('Origin',config.origin).expect(201);
  await other.change(false).expect(401);
  const renewed = await signIn(bob);
  assert.equal(renewed.showNsfw,true);
  await db.query("UPDATE profile_media_auth SET expires_at=now() WHERE scope=$1 AND address=$2 AND kind='session'",[config.scope,bob.address]);
  await renewed.change(false).expect(401);
  assert.equal(await auth.viewerActive(auth.hash(renewed.token)),false);
  assert.equal((await signIn(bob)).showNsfw,true);
});
