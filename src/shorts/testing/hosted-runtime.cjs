// Full hosted feature wiring for disposable loopback integration tests.
// External node transport is controlled; wallet signing and the API sponsor run locally.
require('reflect-metadata');
const { runtimeRequire, runtimeEvidence } = require('./fixture-runtime.cjs');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join, dirname } = require('node:path');
const { DataSource } = require('typeorm');
const { Test } = require('@nestjs/testing');
const { Global, Module } = require('@nestjs/common');

(async () => {
  process.env.DOTENV_CONFIG_PATH = '/dev/null';
  const url = new URL(process.env.SHORTS_TEST_PG_URL);
  const schema = process.env.SHORTS_TEST_SCHEMA;
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(schema, /^shorts_assembled_[a-f0-9]+$/);
  const manifest = JSON.parse(process.env.SHORTS_DEPLOYMENT_JSON);
  const artifact = JSON.parse(process.env.SHORTS_CONTRACT_ARTIFACT_JSON);
  const db = await new DataSource({ type: 'postgres', host: url.hostname, port: Number(url.port),
    username: url.username, password: url.password, database: url.pathname.slice(1), schema,
    extra: { options: `-c search_path=${schema}`, max: 4 } }).initialize();
  class DatabaseModule {}
  Global()(DatabaseModule);
  Module({ providers: [{ provide: DataSource, useValue: db }], exports: [DataSource] })(DatabaseModule);
  const { ShortsFeatureModule } = runtimeRequire('../shorts-feature.module');
  const { ShortsChainService } = runtimeRequire('../shorts-chain.service');
  const { ShortsWorkQueueService } = runtimeRequire('../shorts-work-queue.service');
  const { ShortsStoreService } = runtimeRequire('../shorts-store.service');
  const { ShortsService } = runtimeRequire('../shorts.service');
  const { ShortsHostingService } = runtimeRequire('../shorts-hosting.service');
  const { ShortsGateway } = runtimeRequire('../shorts.gateway');
  const { ShortsStreamingService } = runtimeRequire('../shorts-streaming.service');
  const { ShortsLikeSponsorWorker } = runtimeRequire('../shorts-like-sponsor-worker.service');
  const { ShortsApiLikeSponsorService } = runtimeRequire('../shorts-api-like-sponsor.service');
  const { SHORTS_LIKE_SPONSOR_CONFIG } = runtimeRequire('../shorts-like-sponsorship.config');
  const { ShortsLikeSponsorshipRepository } = runtimeRequire('../shorts-like-sponsorship-repository.service');
  const { ProfileSpendQueueService } = runtimeRequire('../../profile/services/profile-spend-queue.service');
  const { hostedSponsorNode } = require('./hosted-sponsor-node.cjs');
  const { shortsContractPolicy } = runtimeRequire('../shorts-contract-policy');
  const configuration = [{ operator: manifest.operator, max_video_bytes: 100000000, max_comment_chars: 280,
    max_comment_bytes: 1120, comment_cooldown: 0, publishing_enabled: true, likes_enabled: true, comments_enabled: true }, 3];
  const chainState = async () => JSON.parse(await readFile(join(process.env.SHORTS_TEST_FIXTURE_DIR, 'chain.json'), 'utf8'));
  const social = await require('./assembled-social.cjs').socialRuntime(db);
  const module = await Test.createTestingModule({ imports: [DatabaseModule, ...social.imports, ShortsFeatureModule.register()] })
    .overrideProvider(ShortsLikeSponsorWorker).useFactory({ inject: [SHORTS_LIKE_SPONSOR_CONFIG, ShortsLikeSponsorshipRepository, ProfileSpendQueueService], factory: (config, repository, queue) => {
      const worker = new ShortsLikeSponsorWorker(config, repository, queue);
      worker.initialize = async () => { hostedSponsorNode(worker, {}); };
      // Parent drives deterministic ticks, including the second API replica after mining.
      worker.start = () => {};
      return worker;
    } })
    .overrideProvider(ShortsChainService).useFactory({ inject: [ShortsWorkQueueService], factory: work => ({
      release: manifest,
      state: { ...manifest, shorts: [], receipts: [] }, sharedReceipts: true,
      // A bound synthetic artifact exercises real public capability validation;
      // this fixture never encodes, signs or sends a chain transaction.
      artifact,
      contract: { $options: { address: manifest.contract } }, operator: { address: manifest.operator },
      address: value => value, serial: callback => work.run(callback),
      policy: async () => shortsContractPolicy(configuration, manifest.schemaVersion),
      account: async address => ({ address, wallet: '100', available: '0', earned: '0', claimed: '0' }),
      sdk: { getContext: () => ({ onNode: social.node }), api: {
        $host: manifest.node,
        getCurrentKeyBlock: async () => { const { height, keyHash: hash } = await chainState(); return { height, hash }; },
        getTransactionByHash: async hash => {
          const { transaction } = await chainState();
          if (transaction?.hash !== hash) throw Object.assign(new Error('Unknown fixture transaction'), { statusCode: 404 });
          return transaction;
        },
        getTransactionInfoByHash: async hash => {
          const { transaction, callInfo } = await chainState(); assert.equal(transaction.hash, hash); return { callInfo };
        },
        getGenerationByHeight: async height => ({ keyBlock: { height, hash: (await chainState()).keyHash }, microBlocks: (await chainState()).microBlocks?.[height] ?? [] }),
        getStatus: async () => ({ networkId: manifest.network }),
      } },
      readNode: async callback => callback(),
      async read(method, args) {
        if (method === 'get_short') return (await chainState()).shorts[args[0]];
        if (method === 'get_video_stats') {
          const video = (await chainState()).shorts[args[0]];
          assert.ok(video, 'Expected a published fixture video');
          return { likes: video.likes, comments: 0, comment_version: 0 };
        }
        if (method === 'has_liked') return !!(await chainState()).shorts[args[1]]?.likers?.includes(args[0]);
        if (method === 'get_config') return configuration;
        throw new Error(`Unexpected chain read in offline fixture: ${method}`);
      },
      write: () => assert.fail('Hosted API must not sign or write to a chain'),
    }) }).setLogger(false).compile();
  const app = module.createNestApplication({ logger: false, rawBody: true, bodyParser: false });
  // Keep the fixture's historical public/socket paths while exposing the exact
  // production internal target. Express retains originalUrl for HMAC verification.
  app.use((req, _res, next) => {
    if (req.url.startsWith('/api/shorts/internal/')) req.url = req.url.slice(4);
    next();
  });
  app.useBodyParser('json', { limit: '2mb', inflate: false });
  app.enableShutdownHooks(); await app.listen(Number(process.env.SHORTS_TEST_API_PORT || 0), '127.0.0.1');
  await app.get(ShortsApiLikeSponsorService).pending;
  assert.equal(app.get(ShortsStoreService).shared, true);
  assert.throws(() => app.get(ShortsStoreService).db, /unavailable/);
  const shorts = app.get(ShortsService);
  assert.equal(shorts.auth.shared, true); assert.equal(shorts.records.shared, true);
  assert.equal(shorts.media.admission.constructor.name, 'ShortsMediaAdmissionService');
  process.on('message', async message => {
    try {
      if (message?.action === 'like-sponsor') {
        const worker = app.get(ShortsLikeSponsorWorker);
        const result = hostedSponsorNode(worker, message.input);
        await worker.tick();
        process.send?.({ type: 'command', id: message.id, result }); return;
      }
      if (message?.action?.startsWith('delivery-')) {
        assert.equal(process.env.SHORTS_TEST_DELIVERY_OPERATIONS, '1');
        const scope = { network: manifest.network, contract: manifest.contract };
        let result;
        if (message.action === 'delivery-restage') {
          const { ShortsOriginalRestagingService } = runtimeRequire('../shorts-original-restaging.service');
          result = await app.get(ShortsOriginalRestagingService).restage(scope, message.shortId, message.jobId);
        } else if (message.action === 'delivery-prepare') {
          const { ShortsDeliveryPreparationService } = runtimeRequire('../shorts-delivery-preparation.service');
          result = await app.get(ShortsDeliveryPreparationService).prepare(message.shortId, message.jobId);
        } else if (message.action === 'delivery-state') {
          const { ShortsDeliverySelectionService } = runtimeRequire('../shorts-delivery-selection.service');
          result = await app.get(ShortsDeliverySelectionService).state(scope, await shorts.ensurePlayable(message.shortId));
        } else if (message.action === 'delivery-select') {
          const { ShortsDeliveryActivationService } = runtimeRequire('../shorts-delivery-activation.service');
          result = await app.get(ShortsDeliveryActivationService).select(message.shortId, message.sourceKey, message.expected, message.operation, message.kind);
        } else throw new Error('Unsupported delivery operation');
        process.send?.({ type: 'command', id: message.id, result }); return;
      }
      if (message?.action === 'listener') {
        const [row] = await app.get(ShortsGateway).runner.query('SELECT pg_backend_pid() AS pid');
        process.send?.({ type: 'command', id: message.id, pid: row.pid }); return;
      }
      if (message?.action === 'social-notify') {
        await app.get(social.gateway).changed(message.scope, message.accounts);
      } else if (message?.action === 'social-listener') {
        const runner = app.get(social.gateway).runner;
        const rows = runner ? await runner.query('SELECT pg_backend_pid() AS pid') : [];
        process.send?.({ type: 'command', id: message.id, pid: rows[0]?.pid }); return;
      } else if (message?.action === 'social-disconnect') {
        for (const socket of app.get(social.gateway).server.sockets.sockets.values()) socket.conn.close();
      } else if (message?.action === 'dispatch') await app.get(ShortsStreamingService).dispatch();
      else if (message?.action === 'reconcile') await app.get(ShortsHostingService).reconcile();
      else if (message?.action === 'stop') { await app.close(); await db.destroy(); process.send?.({ type: 'stopped' }); process.disconnect(); return; }
      else throw new Error('Unsupported fixture command');
      process.send?.({ type: 'command', id: message.id });
    } catch (error) { process.send?.({ type: 'command', id: message.id, error: error.message }); }
  });
  process.send?.({ type: 'ready', base: await app.getUrl(), runtime: runtimeEvidence() });
})().catch(error => { console.error(error); process.exit(1); });
