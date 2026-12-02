const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DataSource } = require('typeorm');
const { encode, Encoding } = require('@aeternity/aepp-sdk');
const { ShortsTipsService } = require('./shorts-tips.service');
const { SocialTippingTransactionProcessorService } = require('../plugins/social-tipping/services/social-tipping-transaction-processor.service');
const { SocialTippingPlugin } = require('../plugins/social-tipping/social-tipping.plugin');
const { parseShortTip } = require('../tipping/utils/short-tip.util');
const { ShortsTips1796076000000 } = require('../migrations/1796076000000-ShortsTips');
const { Account } = require('../account/entities/account.entity');
const { Post } = require('../social/entities/post.entity');
const { Topic } = require('../social/entities/topic.entity');
const { Token } = require('../tokens/entities/token.entity');
const { Tip } = require('../tipping/entities/tip.entity');
const { Tx } = require('../mdw-sync/entities/tx.entity');
const contract = encode(Buffer.alloc(32, 1), Encoding.ContractAddress);
const creator = encode(Buffer.alloc(32, 2), Encoding.AccountAddress);
const sender = encode(Buffer.alloc(32, 3), Encoding.AccountAddress);
const payload = `TIP_SHORT:ae_uat:${contract}:video-1`;

function fixture(db = {}) {
  const chain = { release: { network: 'ae_uat', contract }, state: { contract }, read: async (_method, [id]) => id === 'video-1' ? { creator, withdrawn: true } : undefined };
  const network = { ensure: async () => {} };
  return { chain, network, service: new ShortsTipsService(chain, db, network) };
}

test('Short tip identities are scoped and recipient-bound, including withdrawn history', async () => {
  const { service, network } = fixture();
  assert.deepEqual(parseShortTip(payload), { network: 'ae_uat', contract, id: 'video-1' });
  for (const wrong of [payload + ':extra', payload.replace(contract, 'ct_bad'), payload.replace('video-1', '../x'), 'TIP_SHORT', payload.replace('ae_uat', 'other')]) assert.equal(parseShortTip(wrong), null);
  assert.equal(await service.accepts(payload, creator), true);
  assert.equal(await service.accepts(payload, sender), false);
  assert.equal(await service.accepts(payload.replace('ae_uat', 'ae_mainnet'), creator), false);
  assert.equal(await service.accepts(payload.replace('video-1', 'missing'), creator), false);
  network.ensure = async () => { throw new Error('network unavailable'); };
  await assert.rejects(service.accepts(payload, creator), /network unavailable/);
});

test('shared spend filter accepts only valid Short targets when enabled', () => {
  const saved = { ...process.env };
  const plugin = new SocialTippingPlugin({}, {}, {});
  const tx = { type: 'SpendTx', raw: { payload: encode(Buffer.from(payload), Encoding.Bytearray) } };
  try {
    Object.assign(process.env, {
      ENABLE_SHORTS: 'true', AE_NETWORK_ID: 'ae_uat', SHORTS_TESTNET_MVP: '1',
      SHORTS_SERVICE_URL: 'https://media.example.org', SHORTS_SERVICE_ENVIRONMENT: 'test',
      SHORTS_SERVICE_SECRET: 'ab'.repeat(32), SHORTS_RATE_KEY: 'cd'.repeat(32),
      SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON: JSON.stringify({ username: 'worker', password: 'test-only' }),
    });
    assert.equal(plugin.filters()[0].predicate(tx), true);
    assert.equal(plugin.filters()[0].predicate({ ...tx, type: 'ContractCallTx' }), false);
    delete process.env.SHORTS_SERVICE_SECRET;
    assert.equal(plugin.filters()[0].predicate(tx), false);
    process.env.ENABLE_SHORTS = 'false';
    assert.equal(plugin.filters()[0].predicate(tx), false);
  } finally { process.env = saved; }
});

test('real shared tip persistence, receipt reconciliation, and reorg cascade', { skip: !process.env.SHORTS_TEST_PG_URL }, async t => {
  const url = new URL(process.env.SHORTS_TEST_PG_URL);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  const schema = `shorts_tips_${randomUUID().replaceAll('-', '')}`;
  const admin = new DataSource({ type: 'postgres', url: url.href });
  await admin.initialize(); await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new DataSource({ type: 'postgres', url: url.href, schema, extra: { options: `-c search_path=${schema}` }, entities: [Account, Post, Topic, Token, Tip, Tx], synchronize: true });
  t.after(async () => { if (db.isInitialized) await db.destroy(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.destroy(); });
  await db.initialize();
  // Exercise the production migration against the previous tips schema.
  await db.query('ALTER TABLE tips DROP COLUMN indexed_tx_hash');
  const migration = new ShortsTips1796076000000();
  await migration.up(db);
  const { service, network } = fixture(db);
  const events = [];
  const processor = new SocialTippingTransactionProcessorService(db.getRepository(Tip), {
    ensureAccountExists: async (address, manager) => {
      await manager.getRepository(Account).upsert({ address }, ['address']);
      return manager.getRepository(Account).findOneByOrFail({ address });
    },
  }, db.getRepository(Post), { queueTrendingScoresForSymbols: async () => {} }, { emit: (...args) => events.push(args) }, service);
  let sequence = 0;
  async function transaction(memo = payload, receiver = creator, from = sender, amount = '1500000000000000001') {
    sequence += 1;
    return db.getRepository(Tx).save({ hash: encode(Buffer.alloc(32, sequence), Encoding.TxHash), block_hash: 'mh_fixture', block_height: 10,
      micro_index: String(sequence), micro_time: String(Date.now()), signatures: [], type: 'SpendTx', sender_id: from, recipient_id: receiver,
      raw: { payload: encode(Buffer.from(memo), Encoding.Bytearray), amount } });
  }
  const valid = await transaction();
  await processor.processTransaction(valid, 'live');
  await processor.processTransaction(valid, 'backward');
  assert.equal(await db.getRepository(Tip).count(), 1);
  assert.equal(events.length, 1);
  const summary = await service.summary('video-1', creator, valid.hash);
  assert.equal(summary.totalTips, '1.500000000000000001');
  assert.equal(summary.count, 1);
  assert.deepEqual(summary.indexedHashes, [valid.hash]);
  // Real HTTP serialization and Nest injection use the same indexed aggregate.
  const { Test } = require('@nestjs/testing');
  const { ShortsController } = require('./shorts.controller');
  const { ShortsService } = require('./shorts.service');
  const { ShortsAuthService } = require('./shorts-auth.service');
  const { ShortsRateGuard } = require('./shorts-rate.guard');
  const request = require('supertest');
  const module = await Test.createTestingModule({ controllers: [ShortsController], providers: [
    { provide: ShortsService, useValue: { ensurePlayable: async () => ({ creator }), config: async () => ({ network: 'ae_uat' }) } },
    { provide: ShortsAuthService, useValue: {} },
    { provide: ShortsTipsService, useValue: service },
  ] }).overrideGuard(ShortsRateGuard).useValue({ canActivate: () => true }).compile();
  const app = module.createNestApplication(); app.setGlobalPrefix('api'); await app.init();
  try {
    const response = await request(app.getHttpServer()).get(`/api/shorts/video-1/tips?pending=${valid.hash}`).expect(200);
    assert.deepEqual(response.body, summary);
    assert.equal((await request(app.getHttpServer()).get('/api/shorts/config').expect(200)).body.tipping, true);
    await request(app.getHttpServer()).get('/api/shorts/video-1/tips?pending=bad').expect(400);
    await request(app.getHttpServer()).get(`/api/shorts/video-1/tips?pending=${valid.hash}&pending=${valid.hash}`).expect(400);
  } finally { await app.close(); }

  for (const row of [await transaction(payload, sender), await transaction(payload, creator, creator), await transaction(payload.replace('video-1', 'missing')), await transaction(payload.replace('ae_uat', 'ae_mainnet')), await transaction(payload, creator, sender, '0')]) {
    assert.equal(await processor.processTransaction(row, 'live'), null);
  }
  assert.equal(await db.getRepository(Tip).count(), 1);
  const retry = await transaction();
  network.ensure = async () => { throw new Error('offline'); };
  await assert.rejects(processor.processTransaction(retry, 'live'), /offline/);
  assert.equal(await db.getRepository(Tip).count(), 1);
  network.ensure = async () => {};
  await processor.processTransaction(retry, 'backward');
  assert.equal((await service.summary('video-1', creator)).totalTips, '3.000000000000000002');
  await db.getRepository(Tx).delete(valid.hash);
  assert.equal(await db.getRepository(Tip).count(), 1);
  assert.deepEqual((await service.summary('video-1', creator, valid.hash)).indexedHashes, []);
  await db.getRepository(Tx).save(valid);
  await processor.processTransaction(valid, 'reorg');
  assert.equal((await service.summary('video-1', creator)).count, 2);
  // Existing profile tips use their unchanged shared flow.
  await processor.processTransaction(await transaction('TIP_PROFILE'), 'live');
  assert.equal((await service.summary('video-1', creator)).count, 2);
  assert.equal(await db.getRepository(Tip).count(), 3);
  await assert.rejects(service.summary('video-1', creator, 'th_bad'), /Invalid pending/);
  await migration.down(db);
});
