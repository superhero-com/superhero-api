require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { DataSource } = require('typeorm');
const { Client } = require('pg');
const { NestFactory } = require('@nestjs/core');
const { UnauthorizedException } = require('@nestjs/common');
const { privateOriginalRecord } = require('./testing/original-record.cjs');
const { runtimeRequire } = require('./testing/fixture-runtime.cjs');
const { ShortsMetadataService } = runtimeRequire('../shorts-metadata.service');
const { ShortsRecordsService } = runtimeRequire('../shorts-records.service');
const { ShortsService } = runtimeRequire('../shorts.service');
const { ShortsController } = runtimeRequire('../shorts.controller');
const { ShortsAuthService } = runtimeRequire('../shorts-auth.service');
const { ShortsAuthGuard } = runtimeRequire('../shorts-auth.guard');
const { ShortsUploadInterceptor } = runtimeRequire('../shorts-upload.interceptor');
const { officialContentPolicy } = runtimeRequire('../shorts-eligibility');
const { Tx } = runtimeRequire('../../mdw-sync/entities/tx.entity');

test('admin hiding overrides public eligibility without rewriting review approval, including demo mode', () => {
  const short = { publication: 'published', moderation: 'approved', safety: { status: 'no_flags' } };
  assert.equal(officialContentPolicy(short).serve, true);
  for (const demo of [false, true]) assert.deepEqual(officialContentPolicy({ ...short, adminHidden: true }, demo), { publish: false, serve: false, discover: false });
  for (const state of [{ moderation: 'rejected' }, { safety: { status: 'blocked' } }, { safety: { status: 'error' } }, { safety: { status: 'review', evidenceHash: 'new' }, visualReviewHash: 'old' }, { publication: 'withdrawn' }])
    assert.equal(officialContentPolicy({ ...short, ...state, adminHidden: false }).serve, false);
});

test('PostgreSQL admin visibility: scoped authority, audit, concurrency, restore rules and public HTTP propagation', { skip: !process.env.SHORTS_TEST_PG_URL, timeout: 60000 }, async t => {
  const url = new URL(process.env.SHORTS_TEST_PG_URL);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
  const suffix = randomUUID().replaceAll('-', '');
  const schema = `visibility_${suffix}`, role = `visibility_admin_${suffix}`;
  const root = new DataSource({ type: 'postgres', url: url.href }); await root.initialize();
  await root.query(`CREATE SCHEMA ${schema}`);
  const rolePassword = randomBytes(24).toString('hex');
  await root.query(`CREATE ROLE ${role} LOGIN NOINHERIT PASSWORD '${rolePassword}'`);
  const db = new DataSource({ type: 'postgres', url: url.href, schema, entities: [Tx], synchronize: true, extra: { options: `-c search_path=${schema}` } });
  await db.initialize();
  const login = new URL(url); login.username = role; login.password = rolePassword;
  const admin = new Client({ connectionString: login.href, options: `-c search_path=${schema}` });
  await admin.connect();
  let app;
  t.after(async () => { if (app) await app.close(); await admin.end(); await db.destroy(); await root.query(`DROP SCHEMA ${schema} CASCADE`); await root.query(`DROP ROLE ${role}`); await root.destroy(); });
  // Exercise the mutation with every existing content trigger, including storage
  // retention and immutable-original checks, as well as the visibility migration.
  await db.query('CREATE TABLE sync_state(id text PRIMARY KEY,tip_height integer,updated_at timestamptz); CREATE TABLE plugin_failed_transaction(plugin_name text,tx_hash text); CREATE TABLE key_blocks(height integer PRIMARY KEY,hash text NOT NULL); CREATE TABLE tips(type varchar,receiver_address varchar)');
  const compiled = process.env.SHORTS_TEST_COMPILED === '1';
  const directory = join(__dirname, '../..', compiled ? 'dist' : 'src', 'migrations');
  const extension = compiled ? '.js' : '.ts';
  const migrations = readdirSync(directory).filter(name => /^\d+-Shorts/.test(name) && name.endsWith(extension) && !name.endsWith('.d.ts')).sort();
  await db.transaction(async manager => {
    for (const file of migrations) { const [Migration] = Object.values(require(join(directory, file))); await new Migration().up(manager.queryRunner); }
  });
  const scope = { network: 'ae_uat', contract: 'ct_visibility' };
  const metadata = new ShortsMetadataService(db);
  await metadata.initialize(scope, 'a'.repeat(64));
  const short = privateOriginalRecord('visible-video', { creator: 'ak_creator', title: 'QA video', topic: 'Nature', bytes: 10, duration: 2, createdAt: 1, moderation: 'approved', publication: 'published', safety: { status: 'no_flags' }, reviewHistory: [{ at: 1, operator: 'reviewer', reason: 'Approved', approved: true, topic: 'Nature' }] });
  await db.query('INSERT INTO shorts_content(network,contract,id,creator,created_at,body) VALUES($1,$2,$3,$4,$5,$6)', [scope.network, scope.contract, short.id, short.creator, short.createdAt, short]);
  await root.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
  const args = [scope.network, scope.contract, short.id, true, 'Administrative review', 'staff@example.test', '1'];
  const mutation = 'SELECT shorts_admin_set_hidden($1,$2,$3,$4,$5,$6,$7::bigint) AS result';
  await assert.rejects(admin.query('SELECT * FROM shorts_admin_content'), { code: '42501' });
  await assert.rejects(admin.query(mutation, args), { code: '42501' });
  await root.query(`GRANT SELECT ON ${schema}.shorts_admin_content TO ${role}; GRANT EXECUTE ON FUNCTION ${schema}.shorts_admin_set_hidden(text,text,text,boolean,text,text,bigint) TO ${role}`);
  await assert.rejects(admin.query('SELECT body FROM shorts_content'), { code: '42501' });
  await assert.rejects(admin.query("UPDATE shorts_content SET body='{}'::jsonb"), { code: '42501' });
  await assert.rejects(admin.query("UPDATE shorts_admin_content SET moderation='approved'"), { code: '0A000' });
  const chain = { release: scope, state: { ...scope, sourceHash: 'a'.repeat(64) }, address: a => a,
    read: async (method) => method === 'has_liked' ? false : { cid: short.cid, creator: short.creator, size: BigInt(short.bytes), likes: 1n } };
  const records = new ShortsRecordsService(chain, metadata);
  const following = { page: async () => ({ ids: [short.id], graph: {}, revision: '1', next: null }), creators: async () => ({ creators: new Set([short.creator]), revision: '1' }) };
  const api = new ShortsService(chain, {}, { counters: async () => ({ views: 1 }) }, {}, {}, {}, {}, records, { status: async () => ({ status: 'confirmed' }) }, undefined, following);
  const deny = async () => { throw new UnauthorizedException(); };
  app = await NestFactory.create({ module: class VisibilityTestModule {}, controllers: [ShortsController], providers: [ShortsAuthGuard, ShortsUploadInterceptor, { provide: ShortsService, useValue: api }, { provide: ShortsAuthService, useValue: { authenticate: deny, operator: deny } }] }, { logger: false });
  await app.listen(0, '127.0.0.1');
  const base = `${await app.getUrl()}/shorts`;
  assert.equal((await fetch(`${base}/shared/${short.id}`)).status, 200);
  assert.equal((await api.catalog()).items.length, 1);
  const before = await metadata.get(scope, short.id);
  const [streamBefore] = await db.query('SELECT generation FROM shorts_stream_jobs');
  const [lifeBefore] = await db.query('SELECT generation FROM shorts_lifecycle_jobs');
  const hidden = (await admin.query(mutation, args)).rows[0].result;
  assert.deepEqual(hidden, { hidden: true, changed: true, revision: '2' });
  assert.deepEqual((await admin.query(mutation, args)).rows[0].result, { ...hidden, changed: false });
  const record = (await metadata.get(scope, short.id)).record;
  assert.deepEqual(record.reviewHistory, short.reviewHistory);
  assert.deepEqual(record.privateMedia, short.privateMedia);
  assert.equal(record.moderation, 'approved'); assert.equal(record.publication, 'published');
  assert.equal(record.visibilityHistory.length, 1); assert.equal(record.visibilityHistory[0].databaseRole, role);
  await assert.rejects(metadata.replace(scope, before.record, before.revision), { status: 409 });
  const [streamAfter] = await db.query('SELECT generation FROM shorts_stream_jobs');
  const [lifeAfter] = await db.query('SELECT generation FROM shorts_lifecycle_jobs');
  assert.equal(BigInt(streamAfter.generation), BigInt(streamBefore.generation) + 1n);
  assert.equal(BigInt(lifeAfter.generation), BigInt(lifeBefore.generation) + 1n);
  const projected = (await admin.query('SELECT * FROM shorts_admin_content')).rows[0];
  assert.equal(projected.is_hidden, true); assert.equal(projected.title, short.title);
  assert.ok(!('body' in projected) && !('privateMedia' in projected));
  assert.equal((await metadata.page(scope, { publishedOnly: true })).items.length, 0);
  assert.equal((await api.catalog()).items.length, 0);
  assert.equal((await api.followingCatalog('ak_viewer')).items.length, 0);
  assert.equal((await api.catalogState('', [short.id])).items.length, 0);
  assert.equal((await api.catalog(short.creator, undefined, true)).items.length, 1);
  assert.equal((await api.reviewPage('operator')).items[0].adminHidden, true);
  for (const path of [`shared/${short.id}`, `playback/${short.id}`, `playback/${short.id}/versions/${'a'.repeat(64)}`, `playback/${short.id}/prepared/${'a'.repeat(64)}`, `playback/${short.id}/generations/job`, `playback/${short.id}/generations/job/prepared/${'a'.repeat(64)}`]) {
    const response = await fetch(`${base}/${path}`); assert.equal(response.status, 404, path);
  }
  assert.equal((await fetch(`${base}/content`)).status, 401);
  assert.equal((await fetch(`${base}/review`)).status, 401);
  const restore = [...args]; restore[3] = false; restore[4] = 'Restriction resolved';
  await assert.rejects(admin.query(mutation, restore), { code: 'SH409' });
  restore[6] = '2';
  assert.equal((await admin.query(mutation, restore)).rows[0].result.changed, true);
  assert.equal((await fetch(`${base}/shared/${short.id}`)).headers.get('cache-control'), 'no-store');
  assert.equal((await api.catalog()).items.length, 1);
  assert.equal((await api.followingCatalog('ak_viewer')).items.length, 1);
  assert.equal((await api.ensurePlayable(short.id)).id, short.id);
  const rehide = [...args]; rehide[6] = '3';
  const attempts = await Promise.all([admin.query(mutation, rehide), db.query(mutation, rehide)]);
  assert.equal(attempts.filter(r => (r.rows ?? r)[0].result.changed).length, 1);
  for (const state of [{ moderation: 'rejected' }, { moderation: 'pending' }, { safety: { status: 'blocked' } }, { safety: { status: 'error' } }, { safety: null }, { safety: { status: 'review', evidenceHash: 'new' }, visualReviewHash: 'old' }, { publication: 'withdrawn' }]) {
    await db.query('UPDATE shorts_content SET body=$1::jsonb,revision=revision+1', [{ ...short, adminHidden: true, ...state }]);
    const current = await metadata.get(scope, short.id); restore[6] = current.revision;
    await assert.rejects(admin.query(mutation, restore), { code: 'SH409' });
    assert.equal((await metadata.get(scope, short.id)).record.adminHidden, true);
  }
  await db.query('UPDATE shorts_content SET body=$1::jsonb,revision=revision+1', [{ ...short, adminHidden: true, safety: { status: 'review', evidenceHash: 'matched' }, visualReviewHash: 'matched' }]);
  restore[6] = (await metadata.get(scope, short.id)).revision;
  assert.equal((await admin.query(mutation, restore)).rows[0].result.hidden, false);
  for (const invalid of [args.map((v, i) => i === 4 ? '' : v), args.map((v, i) => i === 3 ? null : v)]) await assert.rejects(admin.query(mutation, invalid), { code: 'SH400' });
  const wrongScope = [...args]; wrongScope[1] = 'ct_other'; await assert.rejects(admin.query(mutation, wrongScope), { code: 'SH404' });
});
