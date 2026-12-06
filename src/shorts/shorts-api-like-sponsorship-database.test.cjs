const {
  ProfileSpendQueueService,
  SponsorAccountBusyError,
} = require('../profile/services/profile-spend-queue.service');
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { DataSource } = require('typeorm');
const {
  AccountMemory,
  buildTx,
  buildTxHash,
  Tag,
  encode,
  Encoding,
} = require('@aeternity/aepp-sdk');
const { AciContractCallEncoder } = require('@aeternity/aepp-calldata');
const {
  ShortsMetadata,
  ShortsLikeSponsorship,
  ShortsApiLikeSponsorship,
} = require('./testing/schema-migrations.cjs');
const {
  ShortsLikeSponsorshipRepository,
} = require('./shorts-like-sponsorship-repository.service');
const {
  likeSponsorshipPolicy,
  sponsoredLikeTransaction,
} = require('./shorts-like-sponsorship-transaction');
const {
  ShortsLikeSponsorWorker,
} = require('./shorts-like-sponsor-worker.service');
const { signedEnvelope } = require('./testing/sponsor-process.cjs');
const address = (kind) => encode(randomBytes(32), kind);
const policy = likeSponsorshipPolicy({
  gasLimit: 100000,
  gasPrice: '100000000000',
  maxFee: '100000000000000000',
  maxPending: 10,
  maxActorPerDay: 20,
  maxRequestsPerDay: 100,
  ttlBlocks: 20,
});
test(
  'API-owned mainnet sponsor migration, concurrency and persisted-envelope recovery',
  { skip: !process.env.SHORTS_TEST_PG_URL, timeout: 90000 },
  async (t) => {
    const url = new URL(process.env.SHORTS_TEST_PG_URL);
    assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
    const schema = 'shorts_api_sponsor_' + randomUUID().replaceAll('-', '');
    const admin = await new DataSource({
      type: 'postgres',
      url: url.href,
    }).initialize();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const db = await new DataSource({
      type: 'postgres',
      url: url.href,
      schema,
      extra: { options: `-c search_path=${schema}`, max: 8 },
      migrations: [ShortsMetadata, ShortsLikeSponsorship],
    }).initialize();
    const roles = [];
    t.after(async () => {
      await db.destroy();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      for (const r of roles) {
        await admin.query(`DROP OWNED BY ${r}`);
        await admin.query(`DROP ROLE ${r}`);
      }
      await admin.destroy();
    });
    await db.runMigrations({ transaction: 'all' });
    const legacyPayer = AccountMemory.generate().address;
    await db.query(
      'INSERT INTO shorts_like_sponsor_accounts(network,payer,policy,paused) VALUES($1,$2,$3,true)',
      [
        'ae_uat',
        legacyPayer,
        { ...policy, maxTransactionCost: '1', rollingCostLimit: '1' },
      ],
    );
    await new ShortsApiLikeSponsorship().up(db);
    assert.deepEqual(
      (
        await db.query(
          'SELECT policy,paused FROM shorts_like_sponsor_accounts WHERE payer=$1',
          [legacyPayer],
        )
      )[0],
      { policy, paused: true },
    );
    const payer = AccountMemory.generate(),
      actor = AccountMemory.generate(),
      contract = address(Encoding.ContractAddress);
    const release = {
      network: 'ae_mainnet',
      contract,
      sourceHash: 'a'.repeat(64),
    };
    const config = {
      enabled: false,
      storage: 'api',
      secretKey: payer.secretKey,
      release,
      payer: payer.address,
      policy,
    };
    await db.query(
      'INSERT INTO shorts_runtime(network,contract,source_hash,max_pending,max_creator_pending) VALUES($1,$2,$3,100,10)',
      [release.network, contract, release.sourceHash],
    );
    const makeRepo = () =>
      new ShortsLikeSponsorshipRepository(config, undefined, db);
    const repo = makeRepo();
    await repo.initializeHosted();
    assert.equal(
      (await repo.call('verify')).paused,
      false,
      'env disable is independent of an operator database pause',
    );
    config.enabled = true;
    await makeRepo().initializeHosted();
    assert.deepEqual(await repo.call('verify'), {
      kind: 'api',
      apiSponsorVersion: 1,
      paused: false,
      quarantined: false,
    });
    await t.test(
      'API authority is required; public execute permission gives no table or signer access',
      async () => {
        const role = 'sh_api_sponsor_' + randomUUID().replaceAll('-', ''),
          password = randomUUID();
        roles.push(role);
        await admin.query(
          `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER`,
        );
        await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
        const restricted = new URL(url);
        restricted.username = role;
        restricted.password = password;
        const other = await new DataSource({
          type: 'postgres',
          url: restricted.href,
          extra: { options: `-c search_path=${schema}` },
        }).initialize();
        try {
          await assert.rejects(
            other.query('SELECT shorts_api_like_sponsorship($1,$2::jsonb)', [
              'verify',
              JSON.stringify({ ...release, payer: payer.address, policy }),
            ]),
            (e) => e.code === 'SH401',
          );
        } finally {
          await other.destroy();
        }
      },
    );
    await t.test(
      'shared wallet locks coordinate API replicas and different key encodings',
      async () => {
        const first = new ProfileSpendQueueService(db),
          second = new ProfileSpendQueueService(db);
        let release, started;
        const gate = new Promise((resolve) => {
          release = resolve;
        });
        const began = new Promise((resolve) => {
          started = resolve;
        });
        const running = first.enqueueSpend(payer.secretKey, async () => {
          started();
          await gate;
        });
        await began;
        try {
          const { decode } = require('@aeternity/aepp-sdk');
          const hex = Buffer.from(decode(payer.secretKey)).toString('hex');
          await assert.rejects(
            second.enqueueSpend(hex, async () =>
              assert.fail('Competing signer ran'),
            ),
            SponsorAccountBusyError,
          );
          await second.enqueueSpend(
            AccountMemory.generate().secretKey,
            async () => {},
          );
        } finally {
          release();
          await running;
        }
        await second.enqueueSpend(payer.secretKey, async () => {});
        await assert.rejects(
          first.enqueueSpend(payer.secretKey, async () => {
            throw Error('send failed');
          }),
          /send failed/,
        );
        await second.enqueueSpend(payer.secretKey, async () => {});
      },
    );
    await t.test(
      'configuration cannot overwrite payer identity, policy, quarantine or a stored pause',
      async () => {
        await db.query(
          'UPDATE shorts_like_sponsor_accounts SET paused=true,quarantined=true WHERE payer=$1',
          [payer.address],
        );
        await makeRepo().initializeHosted();
        assert.equal((await repo.call('verify')).paused, true);
        assert.equal((await repo.call('verify')).quarantined, true);
        const changed = new ShortsLikeSponsorshipRepository(
          { ...config, policy: { ...policy, maxPending: 11 } },
          undefined,
          db,
        );
        await assert.rejects(changed.initializeHosted(), /policy changed/);
        const replaced = new ShortsLikeSponsorshipRepository(
          { ...config, payer: AccountMemory.generate().address },
          undefined,
          db,
        );
        await assert.rejects(replaced.initializeHosted(), /deployment changed/);
        await db.query(
          'UPDATE shorts_like_sponsor_accounts SET paused=false,quarantined=false WHERE payer=$1',
          [payer.address],
        );
      },
    );
    const coder = new AciContractCallEncoder([
      {
        contract: {
          name: 'Shorts',
          kind: 'contract_main',
          typedefs: [],
          functions: [
            {
              name: 'like',
              arguments: [
                { name: 'id', type: 'string' },
                { name: 'version', type: 'int' },
              ],
              returns: { tuple: [] },
              stateful: true,
              payable: false,
            },
          ],
        },
      },
    ]);
    const rawInner = await actor.signTransaction(
      buildTx({
        tag: Tag.ContractCallTx,
        callerId: actor.address,
        contractId: contract,
        abiVersion: 3,
        amount: 0,
        nonce: 1,
        ttl: 110,
        gasLimit: 100000,
        gasPrice: '100000000000',
        fee: '20000000000000000',
        callData: coder.encodeCall('Shorts', 'like', ['video', 1]),
      }),
      { networkId: 'ae_mainnet', innerTx: true },
    );
    const innerHash = buildTxHash(rawInner),
      request = {
        id: randomUUID(),
        actor: actor.address,
        videoId: 'video',
        innerHash,
        rawInner,
        intent: { nonce: 1, ttl: 110, version: '1' },
      };
    await repo.call('enqueue', request);
    await t.test(
      'concurrent API replicas lease once and preserve the exact reservation over restart',
      async () => {
        const token1 = randomUUID(),
          token2 = randomUUID();
        const claims = await Promise.all([
          repo.call('claim', { token: token1, anchorVersion: 0 }),
          repo.call('claim', { token: token2, anchorVersion: 0 }),
        ]);
        assert.equal(claims.filter(Boolean).length, 1);
        const job = claims.find(Boolean);
        const unsigned = buildTx({
          tag: Tag.PayingForTx,
          payerId: payer.address,
          nonce: 1,
          tx: rawInner,
          fee: '20000000000000000',
        });
        const rawOuter = await payer.signTransaction(unsigned, {
          networkId: 'ae_mainnet',
        });
        const tx = sponsoredLikeTransaction(rawOuter, rawInner, {
          actor: actor.address,
          contract,
          network: 'ae_mainnet',
          payer: payer.address,
          policy,
          payerNonce: 1,
        });
        assert.ok(
          BigInt(tx.cost) > 10000000000000000n,
          'above both retired limits',
        );
        const identity = {
          innerHash,
          token: job.lease_token,
          fence: job.fence,
          anchorVersion: 0,
        };
        await repo.call('reserve', {
          ...identity,
          unsignedOuter: unsigned,
          nonce: 1,
          cost: tx.cost,
        });
        await repo.call('persist', {
          ...identity,
          unsignedOuter: unsigned,
          rawOuter,
          outerHash: tx.outerHash,
          nonce: 1,
          cost: tx.cost,
        });
        config.enabled = false;
        assert.equal(
          await repo.call('authorize', identity),
          false,
          'disabled admission must not rebroadcast signed work',
        );
        config.enabled = true;
        await repo.call('release', identity);
        const restored = makeRepo();
        await restored.initializeHosted();
        let broadcasts = 0,
          signatures = 0,
          mined = false;
        const blockKey = address(Encoding.KeyBlockHash),
          hash = address(Encoding.MicroBlockHash),
          head = { height: 100, hash: address(Encoding.KeyBlockHash) };
        const queue = new ProfileSpendQueueService(db);
        await assert.rejects(
          queue.enqueueSpend(payer.secretKey, async () =>
            assert.fail('Name claim spent a pending Like nonce'),
          ),
          SponsorAccountBusyError,
        );
        const worker = new ShortsLikeSponsorWorker(config, restored, queue);
        worker.account = {
          signTransaction: () => {
            signatures++;
            throw Error('Must reuse signed bytes');
          },
        };
        worker.verify = async () => ({ likesEnabled: true, version: '1' });
        worker.node = {
          getStatus: async () => ({ networkId: 'ae_mainnet' }),
          getCurrentKeyBlock: async () => head,
          getTransactionByHash: async () => {
            if (!mined) throw { statusCode: 404 };
            return {
              hash: tx.outerHash,
              ...signedEnvelope(rawOuter),
              blockHeight: 98,
              blockHash: hash,
            };
          },
          getGenerationByHeight: async () => ({
            keyBlock: { height: 98, hash: blockKey },
            microBlocks: [hash],
          }),
          getTransactionInfoByHash: async () => ({
            callInfo: {
              callerId: actor.address,
              callerNonce: 1,
              contractId: contract,
              height: 98,
              returnType: 'ok',
            },
          }),
          getAccountByPubkey: async () => ({
            kind: 'basic',
            nonce: mined ? 1 : 0,
            balance: 1000000000000000000n,
          }),
          postTransaction: async ({ tx: raw }) => {
            assert.equal(raw, rawOuter);
            broadcasts++;
            return { txHash: tx.outerHash };
          },
        };
        const run = () => worker.tick();
        await run();
        assert.equal(broadcasts, 1);
        assert.equal(signatures, 0);
        mined = true;
        await run();
        const status = await restored.call('status', {
          innerHash,
          actor: actor.address,
        });
        assert.equal(status.status, 'confirmed');
        await queue.enqueueSpend(payer.secretKey, async () => {});
        assert.equal(status.outerHash, tx.outerHash);
        assert.equal(signatures, 0);
        assert.equal((await restored.call('anchor')).version, 1);
        const [saved] = await db.query(
          'SELECT raw_outer,reserved_cost::text FROM shorts_like_sponsorship_jobs WHERE inner_hash=$1',
          [innerHash],
        );
        assert.equal(saved.raw_outer, rawOuter);
        assert.equal(saved.reserved_cost, tx.cost);
      },
    );
    await t.test(
      'daily actor request throttling survives spending-limit removal',
      async () => {
        for (let n = 1; n < 20; n++) {
          const queued = {
            ...request,
            id: randomUUID(),
            innerHash: address(Encoding.TxHash),
            videoId: 'video-' + n,
          };
          await repo.call('enqueue', queued);
          await db.query(
            "UPDATE shorts_like_sponsorship_jobs SET status='rejected' WHERE inner_hash=$1",
            [queued.innerHash],
          );
        }
        await assert.rejects(
          repo.call('enqueue', {
            ...request,
            id: randomUUID(),
            innerHash: address(Encoding.TxHash),
            videoId: 'last',
          }),
        );
      },
    );
  },
);
