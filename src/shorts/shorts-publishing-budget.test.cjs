require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DataSource } = require('typeorm');
const { AccountMemory } = require('@aeternity/aepp-sdk');
const { ShortsMetadataService } = require('./shorts-metadata.service');
const { ShortsPublicationsService } = require('./shorts-publications.service');
const release = require('./releases/mainnet/release.json');
const currentPolicy = require('./releases/mainnet/publishing-policy.json');
const policy = { maxTransactionCost: '3000000000000000', rollingCostLimit: '10000000000000000', ...currentPolicy };
const previous = { ...policy, maxTransactionCost: '2000000000000000' };

test('fee-cap removal preserves both-network journals, function authority, pause state and other policy settings', {
  skip: !process.env.SHORTS_TEST_PG_URL, timeout: 30000,
}, async t => {
  const url = new URL(process.env.SHORTS_TEST_PG_URL); assert.equal(url.hostname, '127.0.0.1');
  const schema = 'shorts_budget_' + randomUUID().replaceAll('-', '');
  const admin = await new DataSource({ type: 'postgres', url: url.href }).initialize();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = await new DataSource({ type: 'postgres', url: url.href, schema,
    extra: { options: `-c search_path=${schema}` } }).initialize();
  t.after(async () => { await db.destroy(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.destroy(); });
  const migrations = require('./testing/schema-migrations.cjs');
  await db.transaction(async manager => {
    for (const name of ['ShortsMetadata', 'ShortsUploads', 'ShortsPublications', 'ShortsPublisherAuthority',
      'ShortsLifecycle', 'ShortsPublicationAdmission', 'ShortsUploadBudget', 'ShortsPublicationExpiry',
      'ShortsMainnetPublishing', 'ShortsHttpPublisher']) await new migrations[name]().up(manager);
  });
  const scope = { network: release.network, contract: release.contract };
  const publications = new ShortsPublicationsService(db), metadata = new ShortsMetadataService(db);
  for (const network of ['ae_mainnet', 'ae_uat']) {
    await metadata.initialize({ ...scope, network }, release.sourceHash);
    await publications.initialize({ ...scope, network }, release.sourceHash, release.operator, previous);
  }
  await db.query('UPDATE shorts_publishing_accounts SET policy=$1', [previous]);
  const creator = AccountMemory.generate().address, id = randomUUID();
  const intent = { id, creator, cid: 'bafy' + 'a'.repeat(50), bytes: 800 };
  await db.query('INSERT INTO shorts_content(network,contract,id,creator,created_at,body) VALUES($1,$2,$3,$4,0,$5)',
    [scope.network, scope.contract, id, creator, JSON.stringify({ ...intent, publication: 'pending' })]);
  await db.query(`INSERT INTO shorts_publication_jobs(network,contract,id,operator,creator,intent,status,
    raw_tx,tx_hash,nonce,ttl,signed_at,reserved_cost,fence)
    VALUES($1,$2,$3,$4,$5,$6,'signed','retained-fixture-bytes','th_fixture',7,123,clock_timestamp(),1900000000000000,4)`,
  [scope.network, scope.contract, id, release.operator, creator, JSON.stringify(intent)]);
  const saved = await db.query('SELECT * FROM shorts_publication_jobs');
  const migrate = () => db.transaction(manager => new migrations.ShortsMainnetPublishingBudget().up(manager));
  const account = async network => (await db.query('SELECT * FROM shorts_publishing_accounts WHERE network=$1', [network]))[0];
  // Neither custom limits nor an unexpected runtime identity can be silently upgraded.
  const custom = { ...previous, maxPending: 12, rollingCostLimit: '9000000000000000' };
  await db.query('UPDATE shorts_publishing_accounts SET policy=$1 WHERE network=$2', [custom, 'ae_mainnet']);
  await migrate(); assert.deepEqual((await account('ae_mainnet')).policy, custom);
  await db.query('UPDATE shorts_publishing_accounts SET policy=$1 WHERE network=$2', [previous, 'ae_mainnet']);
  await db.query('UPDATE shorts_runtime SET source_hash=$1 WHERE network=$2', ['b'.repeat(64), 'ae_mainnet']);
  await migrate(); assert.deepEqual((await account('ae_mainnet')).policy, previous);
  await db.query('UPDATE shorts_runtime SET source_hash=$1 WHERE network=$2', [release.sourceHash, 'ae_mainnet']);
  await migrate(); await migrate(); // Idempotent, including an already signed publication.
  assert.deepEqual((await account('ae_mainnet')).policy, policy);
  assert.equal((await account('ae_mainnet')).paused, true);
  assert.deepEqual((await account('ae_uat')).policy, previous);
  assert.deepEqual(await db.query('SELECT * FROM shorts_publication_jobs'), saved);
  // An already active queue remains active on the same upgrade.
  await db.query('UPDATE shorts_publishing_accounts SET policy=$1,paused=false WHERE network=$2', [previous, 'ae_mainnet']);
  await migrate(); assert.equal((await account('ae_mainnet')).paused, false);
  assert.deepEqual(await db.query('SELECT * FROM shorts_publication_jobs'), saved);
  await assert.rejects(new migrations.ShortsMainnetPublishingBudget().down(db), /Preserve/);
  const functions = () => db.query(`SELECT oid,proname,proowner,proacl,proconfig,prosecdef FROM pg_proc
    WHERE pronamespace=$1::regnamespace AND proname IN ('shorts_publication','shorts_api_publication','shorts_http_publication') ORDER BY proname`, [schema]);
  const identities = await functions(); assert.equal(identities.length, 3);
  await db.query('UPDATE shorts_publishing_accounts SET policy=$1 WHERE network=$2', [custom, 'ae_uat']);
  const accounts = await db.query('SELECT * FROM shorts_publishing_accounts ORDER BY network');
  const bindings = await db.query('SELECT * FROM shorts_publishing_contracts ORDER BY network');
  const removal = new migrations.ShortsPublicationTransactionCosts();
  await db.transaction(manager => removal.up(manager));
  assert.deepEqual(await functions(), identities);
  assert.deepEqual(await db.query('SELECT * FROM shorts_publication_jobs'), saved);
  assert.deepEqual(await db.query('SELECT * FROM shorts_publishing_contracts ORDER BY network'), bindings);
  assert.deepEqual(await db.query('SELECT * FROM shorts_publishing_accounts ORDER BY network'),
    accounts.map(row => {
      const kept = { ...row.policy }; delete kept.maxTransactionCost; delete kept.rollingCostLimit;
      return { ...row, policy: kept };
    }));
  for (const { oid } of identities) {
    const [{ definition }] = await db.query('SELECT pg_get_functiondef($1::oid) AS definition', [oid]);
    assert.doesNotMatch(definition, /maxTransactionCost|rollingCostLimit/);
    assert.match(definition, /reserved_cost=cost/);
  }
  await publications.initialize(scope, release.sourceHash, release.operator, currentPolicy);
  await assert.rejects(removal.down(db), /Preserve/);
});
