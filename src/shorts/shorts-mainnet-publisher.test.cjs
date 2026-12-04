require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { DataSource } = require('typeorm');
const { AccountMemory, encode, Encoding, buildTx, Tag } = require('@aeternity/aepp-sdk');
const { ShortsMetadataService } = require('./shorts-metadata.service');
const { ShortsPublicationsService } = require('./shorts-publications.service');
const { ShortsApiPublicationBoundaryService } = require('./shorts-api-publication-boundary.service');
const { ShortsPublicationBoundaryService } = require('./shorts-publication-boundary.service');
const { publicationCalldata } = require('./shorts-publication-transaction');
const { publisherRole } = require('./testing/publisher-role.cjs');
const { shortsPublisherConfig } = require('./shorts-publisher.config');

for (const network of ['ae_mainnet', 'ae_uat']) {
  test(`${network} API journal and isolated publisher preserve network, role and fee boundaries`, {
    skip: !process.env.SHORTS_TEST_PG_URL,
  }, async t => {
    const url = new URL(process.env.SHORTS_TEST_PG_URL); assert.equal(url.hostname, '127.0.0.1');
    const schema = 'shorts_mainnet_publisher_' + randomUUID().replaceAll('-', '');
    const admin = await new DataSource({ type: 'postgres', url: url.href }).initialize();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const options = { type: 'postgres', url: url.href, schema, extra: { options: `-c search_path=${schema}` } };
    const owner = await new DataSource(options).initialize(), roles = [], connections = [];
    t.after(async () => {
      for (const db of connections) await db.destroy(); await owner.destroy();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      for (const role of roles) await role.dispose(); await admin.destroy();
    });
    const migrations = require('./testing/schema-migrations.cjs');
    await owner.transaction(async manager => {
      for (const name of ['ShortsMetadata','ShortsUploads','ShortsPublications','ShortsPublisherAuthority',
        'ShortsLifecycle','ShortsPublicationAdmission','ShortsUploadBudget','ShortsPublicationExpiry','ShortsMainnetPublishing'])
        await new migrations[name]().up(manager);
    });
    const account = AccountMemory.generate(), creator = AccountMemory.generate().address;
    const scope = { network, contract: encode(randomBytes(32), Encoding.ContractAddress) };
    const policy = { maxTransactionCost: '2000000000000000', rollingCostLimit: '10000000000000000',
      maxPending: 8, maxCreatorPending: 2, leaseMs: 120000, maxTtlBlocks: 30, confirmations: 3 };
    const deployment = { scope, sourceHash: 'a'.repeat(64), operator: account.address, policy };
    await new ShortsMetadataService(owner).initialize(scope, deployment.sourceHash);
    await new ShortsPublicationsService(owner).initialize(scope, deployment.sourceHash, account.address, policy);
    const apiRole = await publisherRole(admin, { url: url.href, schema, scope, kind: 'api' }); roles.push(apiRole);
    await owner.query('DELETE FROM shorts_publisher_principals WHERE role_name=$1', [apiRole.role]);
    await owner.query(`REVOKE EXECUTE ON FUNCTION shorts_publication(text,jsonb) FROM ${apiRole.role}`);
    await owner.query(`GRANT SELECT,UPDATE ON shorts_runtime,shorts_content TO ${apiRole.role};
      GRANT SELECT,INSERT,UPDATE,DELETE ON shorts_publishing_accounts,shorts_publishing_contracts,shorts_publication_jobs TO ${apiRole.role}`);
    const signerRole = await publisherRole(admin, { url: url.href, schema, scope, kind: 'publisher' }); roles.push(signerRole);
    const apiDb = await new DataSource({ ...options, url: apiRole.url }).initialize(); connections.push(apiDb);
    const signerDb = await new DataSource({ ...options, url: signerRole.url }).initialize(); connections.push(signerDb);
    const api = new ShortsApiPublicationBoundaryService(apiDb, new ShortsPublicationsService(apiDb));
    const signer = new ShortsPublicationBoundaryService(signerDb);
    await api.initialize(deployment); await api.verify(deployment, 'api'); await signer.verify(deployment, 'publisher');
    const { ShortsPublisherSetupService } = require('./shorts-publisher-setup.service');
    const { freeReleaseFixture } = require('./shorts-release.fixture.cjs');
    const release = freeReleaseFixture({ ...scope, sourceHash: deployment.sourceHash, operator: account.address,
      node: network === 'ae_mainnet' ? 'https://mainnet.aeternity.io' : 'https://testnet.aeternity.io',
      middleware: network === 'ae_mainnet' ? 'https://mainnet.aeternity.io/mdw' : 'https://testnet.aeternity.io/mdw' }).release;
    const setupEnv = { ENABLE_SHORTS: 'true', AE_NETWORK_ID: network, SHORTS_TESTNET_MVP: network === 'ae_uat' ? '1' : '0',
      SHORTS_DEPLOYMENT_JSON: JSON.stringify(release), SHORTS_PUBLISHING_POLICY_JSON: JSON.stringify(policy) };
    const setup = new ShortsPublisherSetupService(owner, new ShortsMetadataService(owner), new ShortsPublicationsService(owner));
    await assert.rejects(setup.setPaused(false, { ...setupEnv, SHORTS_PUBLISHING_POLICY_JSON: JSON.stringify({ ...policy, maxPending: 9 }) }), /exact initialized/);
    await assert.rejects(setup.setPaused(false, { ...setupEnv, SHORTS_OPERATOR_KEY_JSON: '{}' }), /without a signing key/);
    const createdRole = 'shpub_' + randomUUID().replaceAll('-', '');
    roles.push({ dispose: async () => { await admin.query(`DROP OWNED BY ${createdRole}`); await admin.query(`DROP ROLE ${createdRole}`); } });
    const createEnv = { ...setupEnv, SHORTS_PUBLISHER_DB_ROLE: createdRole, SHORTS_PUBLISHER_DB_PASSWORD: randomBytes(32).toString('hex') };
    await setup.setup(createEnv); await setup.setup(createEnv);
    const [created] = await owner.query('SELECT role_name,kind FROM shorts_publisher_principals WHERE role_name=$1', [createdRole]);
    assert.deepEqual(created, { role_name: createdRole, kind: 'publisher' });
    await assert.rejects(setup.setup({ ...createEnv, SHORTS_PUBLISHER_DB_PASSWORD: 'unsafe-password' }), /hex password/);

    assert.equal((await owner.query('SELECT paused FROM shorts_publishing_accounts'))[0].paused, network === 'ae_mainnet');
    for (const action of ['claim','persist','authorize','renew','release','settle','reconcile','expire']) {
      await assert.rejects(apiDb.query('SELECT shorts_api_publication($1,$2::jsonb)', [action, JSON.stringify({ ...scope })]), { code: 'SH401' });
    }
    await assert.rejects(signerDb.query('SELECT shorts_api_publication($1,$2::jsonb)', ['verify', JSON.stringify(scope)]), { code: 'SH401' });
    await assert.rejects(signerDb.query('SELECT * FROM shorts_publication_jobs'), { code: '42501' });
    await assert.rejects(api.verify({ ...deployment, scope: { ...scope, network: network === 'ae_mainnet' ? 'ae_uat' : 'ae_mainnet' } }, 'api'), { status: 403 });
    await assert.rejects(signer.verify({ ...deployment, sourceHash: 'b'.repeat(64) }, 'publisher'), { status: 403 });
    await assert.rejects(api.initialize({ ...deployment, policy: { ...policy, maxPending: 9 } }), { status: 409 });
    const record = { id: randomUUID(), creator, title: 'Offline owned fixture', cid: 'bafy' + 'a'.repeat(50), bytes: 800,
      publication: 'pending', moderation: 'approved', safety: { status: 'no_flags' } };
    await owner.query('INSERT INTO shorts_content(network,contract,id,creator,created_at,body) VALUES($1,$2,$3,$4,0,$5::jsonb)',
      [network, scope.contract, record.id, creator, JSON.stringify(record)]);
    if (network === 'ae_mainnet') {
      assert.equal(await api.capacity(deployment, record.id, creator), false);
      await assert.rejects(api.enqueue(deployment, record.id, creator), { status: 503 });
      assert.equal(await signer.claim(deployment), undefined);
      // Activation here is confined to the disposable test database.
      assert.equal((await setup.setPaused(false, setupEnv)).paused, false);
    }
    await api.initialize(deployment); // A restart never reapplies the initial pause.
    assert.equal((await owner.query('SELECT paused FROM shorts_publishing_accounts'))[0].paused, false);
    assert.equal(await api.capacity(deployment, record.id, creator), true);
    await api.enqueue(deployment, record.id, creator);
    const queued = await api.enqueue(deployment, record.id, creator); assert.equal(queued.status, 'queued');
    await assert.rejects(api.status(deployment, record.id, account.address), { status: 403 });
    const claim = await signer.claim(deployment);
    const transaction = buildTx({ tag: Tag.ContractCallTx, callerId: account.address, contractId: scope.contract,
      abiVersion: 3, amount: 0, callData: publicationCalldata(claim.intent), nonce: 1, ttl: 110,
      gasLimit: 100000, gasPrice: 1000000000, fee: '1000000000000000' });
    const wrong = await account.signTransaction(transaction, { networkId: network === 'ae_mainnet' ? 'ae_uat' : 'ae_mainnet' });
    await assert.rejects(signer.persistSigned(deployment, claim, wrong, 0, 100), { status: 400 });
    const raw = await account.signTransaction(transaction, { networkId: network });
    const signed = await signer.persistSigned(deployment, claim, raw, 0, 100);
    assert.equal((await signer.authorizeBroadcast(deployment, signed)).rawTransaction, raw);
    const status = await api.status(deployment, record.id, creator);
    assert.equal(status.transactionHash, signed.transactionHash); assert.ok(!JSON.stringify(status).includes(raw));
    await owner.query(`REVOKE UPDATE ON shorts_publication_jobs FROM ${apiRole.role}`);
    await assert.rejects(api.verify(deployment, 'api'), { status: 403 });
    await owner.query(`GRANT UPDATE ON shorts_publication_jobs TO ${apiRole.role}`);
    await api.verify(deployment, 'api');
  });
}

test('bundled mainnet publisher configuration accepts runtime key values and rejects demo/network mixing', async () => {
  const env = { ENABLE_SHORTS: 'true', AE_NETWORK_ID: 'ae_mainnet', SHORTS_OPERATOR_KEY_JSON: JSON.stringify({ secretKey: 'fixture-only' }) };
  const cfg = await shortsPublisherConfig(env);
  assert.equal(cfg.scope.network, 'ae_mainnet'); assert.equal(cfg.release.contract, cfg.scope.contract);
  assert.equal(cfg.policy.maxTransactionCost, '3000000000000000'); assert.equal(cfg.policy.rollingCostLimit, '10000000000000000');
  for (const patch of [{ AE_NETWORK_ID: 'wrong' }, { SHORTS_TESTNET_MVP: '1' }, { SHORTS_DEMO_AUTO_APPROVE: '1' },
    { SHORTS_DEMO_CONNECTED_WALLET: '1' }, { SHORTS_IPFS_TOKEN: 'fixture' }, { ENABLE_SHORTS: 'false' }])
    await assert.rejects(shortsPublisherConfig({ ...env, ...patch }));
});
