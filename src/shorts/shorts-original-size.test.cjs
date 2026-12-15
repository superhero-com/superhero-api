const migrations = require('./testing/schema-migrations.cjs');
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { DataSource } = require('typeorm');
const { ShortsMetadataService } = require('./shorts-metadata.service');
const { ShortsUploadRecordsService } = require('./shorts-upload-records.service');
const { ShortsUploadPolicyService, shortsUploadPolicyConfig } = require('./shorts-upload-policy.service');
const { workerRole } = require('./testing/worker-role.cjs');

test('300 MB originals persist 287 parts and are invisible to smaller workers', {
  skip: !process.env.SHORTS_TEST_PG_URL, timeout: 120000,
}, async t => {
  const url = new URL(process.env.SHORTS_TEST_PG_URL);
  assert.equal(url.hostname, '127.0.0.1');
  const schema = 'shorts_original_size_' + randomUUID().replaceAll('-', '');
  const admin = new DataSource({ type: 'postgres', url: url.href });
  await admin.initialize();
  let db, worker, identity;
  t.after(async () => {
    if (worker?.isInitialized) await worker.destroy();
    if (db?.isInitialized) await db.destroy();
    if (identity) await identity.dispose();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.destroy();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const extra = { options: `-c search_path=${schema}`, max: 3 };
  db = new DataSource({ type: 'postgres', url: url.href, schema, extra });
  await db.initialize();
  await db.transaction(async manager => {
    const indexTables = new Set(['ShortsChainIndex', 'ShortsCoverage', 'ShortsIndexNetwork', 'ShortsStudio', 'ShortsFollowing', 'ShortsTips']);
    for (const [name, Migration] of Object.entries(migrations)) {
      if (!name.startsWith('Shorts') || indexTables.has(name)) continue;
      await new Migration().up(manager);
      if (name === 'ShortsOriginalSize') break;
    }
  });
  const scope = { network: 'ae_uat', contract: 'ct_uploadfixture' };
  const creator = 'ak_creator', id = 'original', sha = createHash('sha256').update(id).digest('hex');
  const metadata = new ShortsMetadataService(db);
  const records = new ShortsUploadRecordsService(db, metadata);
  await metadata.initialize(scope, sha, 30, 30);
  await metadata.configureUploadBudget(scope, { uploads: 500, sourceBytes: 20971520000 });
  const policy = new ShortsUploadPolicyService(shortsUploadPolicyConfig({}));
  const input = policy.accept({ bytes: 300000000, sha256: sha, title: 'Original', topic: 'Art', rights: true, details: {} }, { maxVideoBytes: 300000000 });
  await records.create(scope, id, creator, input);
  for (let index = 0; index < 287; index++) {
    const object = {
      key: `${'a'.repeat(402)}${String(index).padStart(3, '0')}/${'a'.repeat(32)}/${sha}`,
      keyId: 'a'.repeat(32), bytes: Math.min(1048576, input.bytes - index * 1048576), sha256: sha,
    };
    await records.reserveDirect(scope, id, creator, index, object);
    await records.bindDirectChecksum(scope, id, creator, index, sha);
    await records.part(scope, id, creator, index, object);
  }
  const sealed = await records.seal(scope, id, creator);
  assert.equal(sealed.parts.length, 287);
  assert.equal(sealed.parts.at(-1).object.bytes, input.bytes % 1048576);
  await records.enqueue(scope, id, creator, { key: `source/manifest/key1/${sha}`, keyId: 'key1', bytes: 200000, sha256: sha });
  identity = await workerRole(admin, { url: url.href, schema, scope });
  worker = new DataSource({ type: 'postgres', url: identity.url, schema, extra });
  await worker.initialize();
  const claim = async maxSourceBytes => (await worker.query('SELECT shorts_media_worker($1,$2::jsonb) AS result',
    ['claim', JSON.stringify({ ...scope, sourceHash: sha, mediaProtocol: 3, leaseMs: 120000, maxSourceBytes })]))[0].result;
  assert.equal(await claim(100000000), null);
  assert.equal((await claim(300000000)).input.acceptedMaxBytes, 300000000);
  await assert.rejects(db.transaction(q => new migrations.ShortsOriginalSize().down(q)), /Preserve accepted/);
});
