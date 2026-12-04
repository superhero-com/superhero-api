require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { Test } = require('@nestjs/testing');
const { DataSource } = require('typeorm');
const { AccountMemory, encode, Encoding, buildTx, Tag, buildTxHash } = require('@aeternity/aepp-sdk');
const { ShortsHttpPublisherCoordinator, ShortsHttpPublisherController } = require('./shorts-http-publisher.controller');
const { ShortsServiceTransport } = require('./shorts-service-transport');
const { serviceKeys, signServiceRequest } = require('./shorts-service-protocol');
const { ShortsAvailabilityService } = require('./shorts-availability.service');
const { ShortsMetadataService } = require('./shorts-metadata.service');
const { ShortsPublicationsService } = require('./shorts-publications.service');
const { ShortsApiPublicationBoundaryService } = require('./shorts-api-publication-boundary.service');
const { publicationCalldata } = require('./shorts-publication-transaction');
const { publisherRole } = require('./testing/publisher-role.cjs');

test('HTTP publisher is lazy and unavailable configuration does not add a startup failure', async () => {
  const availability = new ShortsAvailabilityService(true);
  const service = new ShortsHttpPublisherCoordinator({ isInitialized: false }, availability, {});
  assert.equal(service.onModuleInit, undefined);
  await assert.rejects(service.run({}), { status: 503 });
  assert.equal(availability.available, true);
});

for (const network of ['ae_mainnet', 'ae_uat']) test(`${network}: shared-secret HTTP publisher owns no SQL login`, {
  skip: !process.env.SHORTS_TEST_PG_URL, timeout: 60000,
}, async t => {
  const url = new URL(process.env.SHORTS_TEST_PG_URL); assert.equal(url.hostname, '127.0.0.1');
  const schema = 'shorts_http_' + randomUUID().replaceAll('-', '');
  const admin = await new DataSource({ type: 'postgres', url: url.href }).initialize();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const options = { type: 'postgres', url: url.href, schema, extra: { options: `-c search_path=${schema}` } };
  const owner = await new DataSource(options).initialize(), roles = [], connections = [];
  let app;
  t.after(async () => {
    if (app) await app.close();
    for (const db of connections) await db.destroy();
    await owner.destroy(); await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    for (const role of roles) await role.dispose(); await admin.destroy();
  });
  const migrations = require('./testing/schema-migrations.cjs');
  await owner.transaction(async manager => {
    for (const name of ['ShortsMetadata', 'ShortsUploads', 'ShortsPublications', 'ShortsPublisherAuthority',
      'ShortsLifecycle', 'ShortsPublicationAdmission', 'ShortsUploadBudget', 'ShortsPublicationExpiry',
      'ShortsMainnetPublishing', 'ShortsHttpPublisher', 'ShortsPublicationTransactionCosts']) await new migrations[name]().up(manager);
  });
  const account = AccountMemory.generate(), creator = AccountMemory.generate().address;
  const scope = { network, contract: encode(randomBytes(32), Encoding.ContractAddress) };
  const policy = {
    maxPending: 8, maxCreatorPending: 4, leaseMs: 120000, maxTtlBlocks: 30, confirmations: 3 };
  const deployment = { scope, sourceHash: 'a'.repeat(64), operator: account.address, policy };
  await new ShortsMetadataService(owner).initialize(scope, deployment.sourceHash);
  await new ShortsPublicationsService(owner).initialize(scope, deployment.sourceHash, account.address, policy);
  const apiRole = await publisherRole(admin, { url: url.href, schema, scope, kind: 'api' }); roles.push(apiRole);
  await owner.query('DELETE FROM shorts_publisher_principals WHERE role_name=$1', [apiRole.role]);
  await owner.query(`REVOKE EXECUTE ON FUNCTION shorts_publication(text,jsonb) FROM ${apiRole.role};
    GRANT SELECT,UPDATE ON shorts_runtime,shorts_content TO ${apiRole.role};
    GRANT SELECT,INSERT,UPDATE,DELETE ON shorts_publishing_accounts,shorts_publishing_contracts,shorts_publication_jobs TO ${apiRole.role}`);
  const apiDb = await new DataSource({ ...options, url: apiRole.url }).initialize(); connections.push(apiDb);
  const legacyRole = await publisherRole(admin, { url: url.href, schema, scope, kind: 'publisher' }); roles.push(legacyRole);
  const legacyDb = await new DataSource({ ...options, url: legacyRole.url }).initialize(); connections.push(legacyDb);
  await assert.rejects(legacyDb.query('SELECT shorts_http_publication($1,$2::jsonb)',
    ['verify', JSON.stringify({ ...scope })]), { code: 'SH401' });
  const queue = new ShortsApiPublicationBoundaryService(apiDb, new ShortsPublicationsService(apiDb));
  await queue.initialize(deployment);
  let enabled = false;
  const coordinator = new ShortsHttpPublisherCoordinator(apiDb, new ShortsAvailabilityService(),
    { policy: async () => ({ publishingEnabled: enabled }) });
  coordinator.config = async () => deployment;
  const keys = serviceKeys({ SHORTS_SERVICE_ENVIRONMENT: network === 'ae_mainnet' ? 'mainnet-development' : 'testnet-development',
    SHORTS_SERVICE_KEY_ID: 'publisher-test', SHORTS_SERVICE_SECRET: randomBytes(32).toString('hex') });
  const nonces = new Set();
  const transport = Object.create(ShortsServiceTransport.prototype);
  transport.config = { keys, audience: 'api' };
  transport.redis = { ping: async () => 'PONG', disconnect() {},
    set: async key => { if (nonces.has(key)) return null; nonces.add(key); return 'OK'; } };
  const module = await Test.createTestingModule({ controllers: [ShortsHttpPublisherController], providers: [
    { provide: ShortsHttpPublisherCoordinator, useValue: coordinator },
    { provide: ShortsServiceTransport, useValue: transport },
  ] }).compile();
  app = module.createNestApplication({ rawBody: true, logger: false });
  app.setGlobalPrefix('api'); await app.listen(0, '127.0.0.1');
  const origin = await app.getUrl(), path = '/api/shorts/internal/publisher/v1/operations';
  const request = (action, data = {}, patch = {}) => ({ ...deployment, action, data, ...patch });
  const send = async (value, headerPatch = {}, supplied) => {
    const body = Buffer.from(JSON.stringify(value));
    const headers = supplied || { 'content-type': 'application/json', ...signServiceRequest(keys, 'api', 'POST', path, body), ...headerPatch };
    const response = await fetch(origin + path, { method: 'POST', body, headers });
    return { status: response.status, body: await response.json(), headers };
  };
  const rpc = async (action, data = {}, patch = {}) => {
    const result = await send(request(action, data, patch));
    assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body.result;
  };
  const first = await send(request('verify')); assert.equal(first.status, 200);
  assert.equal(first.body.result.httpPublisherVersion, 1);
  assert.equal((await send(request('verify'), {}, first.headers)).status, 401);
  assert.equal((await send(request('verify'), { 'x-shorts-service': 'invalid' })).status, 401);
  for (const patch of [{ sourceHash: 'b'.repeat(64) }, { operator: creator },
    { scope: { ...scope, network: network === 'ae_mainnet' ? 'ae_uat' : 'ae_mainnet' } },
    { policy: { ...policy, maxPending: 9 } }]) assert.equal((await send(request('verify', {}, patch))).status, 403);
  assert.equal((await send(request('query', { sql: 'SELECT 1' }))).status, 400);
  assert.equal((await send(request('claim', { rawTransaction: 'tx_bad' }))).status, 400);
  assert.equal((await send(request('resume'))).status, 409);
  enabled = true; assert.deepEqual(await rpc('resume'), { paused: false });
  await queue.initialize(deployment); assert.equal((await rpc('verify')).paused, false);
  const content = async () => {
    const record = { id: randomUUID(), creator, title: 'Owned fixture', cid: 'bafy' + 'a'.repeat(50), bytes: 800,
      publication: 'pending', moderation: 'approved', safety: { status: 'no_flags' } };
    await owner.query('INSERT INTO shorts_content(network,contract,id,creator,created_at,body) VALUES($1,$2,$3,$4,0,$5::jsonb)',
      [network, scope.contract, record.id, creator, JSON.stringify(record)]);
    await queue.enqueue(deployment, record.id, creator); return record;
  };
  const a = await content(), b = await content();
  let claim = await rpc('claim', { id: b.id }); assert.equal(claim.id, b.id);
  const identity = () => ({ id: claim.id, token: claim.token, fence: claim.fence });
  assert.equal(await rpc('claim', { id: a.id }), null);
  await rpc('renew', identity()); await rpc('release', identity());
  claim = await rpc('claim', { id: b.id });
  const raw = await account.signTransaction(buildTx({ tag: Tag.ContractCallTx, callerId: account.address,
    contractId: scope.contract, abiVersion: 3, amount: 0, callData: publicationCalldata(claim.intent),
    nonce: 1, ttl: 110, gasLimit: 100000, gasPrice: 1000000000, fee: '20000000000000000' }), { networkId: network });
  const payload = { ...identity(), intent: claim.intent, rawTransaction: raw, accountNonce: 0, height: 100 };
  assert.equal((await send(request('persist', { ...payload, intent: { ...claim.intent, bytes: 801 } }))).status, 400);
  assert.equal((await rpc('persist', payload)).transactionHash, buildTxHash(raw));
  assert.equal((await rpc('persist', payload)).transactionHash, buildTxHash(raw));
  const status = await rpc('status', { id: b.id, creator });
  assert.ok(!JSON.stringify(status).includes(raw)); assert.equal(status.status, 'signed');
  assert.equal((await rpc('authorize', identity())).rawTransaction, raw);
  await rpc('pause'); assert.equal(await rpc('authorize', identity()), null);
  const proof = { transactionHash: buildTxHash(raw), blockHash: encode(randomBytes(32), Encoding.MicroBlockHash),
    height: 101, tipHeight: 104, result: 'ok' };
  await rpc('settle', { ...identity(), ...proof });
  await rpc('settle', { ...identity(), ...proof });
  assert.equal((await rpc('status', { id: b.id, creator })).status, 'confirmed');
  await rpc('resume');
  claim = await rpc('claim', { id: a.id });
  await owner.query(`UPDATE shorts_content SET body=jsonb_set(body,'{moderation}','"rejected"') WHERE id=$1`, [a.id]);
  await rpc('release', identity()); assert.equal(await rpc('claim', { id: a.id }), null);
  assert.equal((await rpc('status', { id: a.id, creator })).status, 'cancelled');
  const c = await content(); claim = await rpc('claim', { id: c.id });
  const expiring = await account.signTransaction(buildTx({ tag: Tag.ContractCallTx, callerId: account.address,
    contractId: scope.contract, abiVersion: 3, amount: 0, callData: publicationCalldata(claim.intent),
    nonce: 2, ttl: 110, gasLimit: 100000, gasPrice: 1000000000, fee: '20000000000000000' }), { networkId: network });
  await rpc('persist', { ...identity(), intent: claim.intent, rawTransaction: expiring, accountNonce: 1, height: 100 });
  const expiry = { ...identity(), transactionHash: buildTxHash(expiring), accountNonce: 1,
    blockHash: encode(randomBytes(32), Encoding.KeyBlockHash), height: 111, tipHeight: 114 };
  assert.equal((await send(request('expire', { ...expiry, height: 110 }))).status, 409);
  await rpc('expire', expiry);
  const [{ cost }] = await owner.query('SELECT sum(reserved_cost)::text AS cost FROM shorts_publication_jobs WHERE operator=$1', [account.address]);
  assert.equal(cost, '40200000000000000');
  assert.equal((await rpc('status', { id: c.id, creator })).expiryHeight, 111);
  const d = await content(); claim = await rpc('claim', { id: d.id });
  await rpc('reconcile', { ...identity(), intent: claim.intent,
    blockHash: encode(randomBytes(32), Encoding.KeyBlockHash), height: 111, tipHeight: 114 });
  assert.equal((await rpc('status', { id: d.id, creator })).status, 'reconciled');
  await owner.query(`REVOKE UPDATE ON shorts_publication_jobs FROM ${apiRole.role}`);
  assert.equal((await send(request('verify'))).status, 403);
});
