const {
  ShortsMediaAdmission,
  ShortsMetadata,
  ShortsLifecycle,
} = require('./testing/schema-migrations.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { DataSource } = require('typeorm');
const {
  ShortsLifecycleJobsService,
} = require('./shorts-lifecycle-jobs.service');
const {
  ShortsHostedHostingService,
} = require('./shorts-hosted-hosting.service');
const { ShortsMediaService } = require('./shorts-media.service');
const { ShortsPackageService } = require('./shorts-package.service');
const { ShortsService } = require('./shorts.service');
const { ShortsController } = require('./shorts.controller');

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const scope = { network: 'ae_uat', contract: 'ct_lifecycle' };
const hash = 'a'.repeat(64);
const item = (id, overrides = {}) => require('./testing/original-record.cjs').originalRecord(id, {
  creator:'ak_creator', bytes:10, duration:2, createdAt:1, moderation:'approved', safety:{status:'no_flags'}, publication:'published', ...overrides,
});
const assertNo = () =>
  assert.fail(
    'hosted lifecycle must not enumerate the library, inspect all pins or delete storage',
  );

function workerFixture(records, options = {}) {
  const effects = [],
    results = [];
  let index = 0;
  const claims = records.map((r) => ({
    id: r.id,
    token: randomUUID(),
    generation: '1',
    fence: '1',
  }));
  const chain = {
    release: { network: 'ae_uat', contract: scope.contract },
    state: { contract: scope.contract, sourceHash: hash },
    serial: () => assert.fail('Hosted lifecycle must not hold the local mutation queue'),
    read: async (_method, [id]) => {
      const s = records.find((r) => r.id === id);
      return options.video
        ? options.video(s)
        : { creator: s.creator, cid: s.cid, size: s.bytes, withdrawn: false };
    },
  };
  const registry = {
    shared: true,
    all: assertNo,
    get: async (id) => structuredClone(records.find((r) => r.id === id)),
  };
  const jobs = {
    verify: async () => {},
    claim: async () => claims[index++],
    renew: async () => true,
    settle: async (_s, c, r) => {
      results.push([c.id, r]);
      return true;
    },
  };
  const media = {
    pins: assertNo,
    unpin: assertNo,
    pinned: async () => false,
    pin: async (s) => effects.push(['pin', s.id]),
    ensurePinned: async (short, signal) => media.pin(short, signal),
  };
  const shorts = {
    demoAutoApprove: false,
    matchesPublication: ShortsService.prototype.matchesPublication,
    publisher: {
      status: async () => options.job,
      capacity: async () => true,
      enqueue: async (id) => effects.push(['enqueue', id]),
    },
    publish: () => assert.fail('Recovery must not re-enter the HTTP publication path'),
    publication: async (_creator, id) => effects.push(['project', id]),
    retryInspection: async (id) => effects.push(['scan', id]),
  };
  return {
    worker: new ShortsHostedHostingService(
      chain,
      media,
      shorts,
      registry,
      jobs,
      options.limits,
      options.retirements,
    ),
    chain,
    registry,
    jobs,
    media,
    shorts,
    effects,
    results,
  };
}

test('hosted recovery bounds each pass, coalesces calls and never auto-publishes private/denied content', async () => {
  const records = [
    item('draft', { publication: undefined }),
    item('denied', { moderation: 'rejected' }),
    item('withdrawn', { publication: 'withdrawn' }),
    item('error', {
      moderation: 'pending',
      safety: { status: 'error', checkedAt: 1 },
    }),
    ...Array.from({ length: 15 }, (_, n) => item(`live${n}`)),
  ];
  const f = workerFixture(records);
  const first = f.worker.reconcile();
  assert.equal(first, f.worker.reconcile());
  await first;
  assert.equal(f.results.length, 10);
  assert.equal(f.effects.filter((e) => e[0] === 'pin').length, 6);
  assert.deepEqual(
    f.effects.filter((e) => e[0] === 'scan'),
    [['scan', 'error']],
  );
  assert.equal(
    f.effects.some((e) => e[0] === 'publish'),
    false,
  );
  assert.deepEqual(
    f.results.find((r) => r[0] === 'withdrawn'),
    ['withdrawn', 'retention_pending'],
  );
  await f.worker.reconcile();
  assert.equal(f.results.length, 19);
  await f.worker.onModuleDestroy();
  await f.worker.reconcile();
  assert.equal(f.results.length, 19);
});

test('published original recovery checks each independent pin and repairs missing groups without republishing', async () => {
  const descriptor = require('./testing/hls-v3.json').descriptor;
  for (const missing of [descriptor.cid, descriptor.derivatives.cid, descriptor.derivatives.assetsCid, undefined]) {
    const record = item(descriptor.id, structuredClone(descriptor)), f = workerFixture([record]), checked = [];
    f.media.pinned = async cid => { checked.push(cid); return cid !== missing; };
    await f.worker.reconcile();
    assert.deepEqual(f.effects, missing ? [['pin', record.id]] : []);
    assert.deepEqual(f.results, [[record.id, 'checked']]);
    if (!missing) assert.deepEqual(checked, [record.cid, record.derivatives.cid, record.derivatives.assetsCid]);
    await f.worker.onModuleDestroy();
  }
});

test('retired original input packages stay retired while source and assets recover normally', async () => {
  const golden = require('./testing/hls-v3.json'), descriptor = golden.descriptor;
  for (const missing of [descriptor.cid, descriptor.derivatives.cid, descriptor.derivatives.assetsCid, undefined]) {
    const record = item(descriptor.id, structuredClone(descriptor)), checked = [];
    const f = workerFixture([record], { retirements: { get: async (_scope,id,key) => {
      assert.equal(id,record.id); assert.deepEqual(_scope,scope);
      assert.equal(key,require('./hls-protocol/hls-package').sourceKey({ ...descriptor,...scope }));
      return { inputCid:record.derivatives.cid,generationJobId:record.id };
    } } });
    f.media.pinned = async cid => { checked.push(cid); return cid !== missing; };
    f.media.pin = () => assert.fail('retired inputs must not be restored');
    f.media.restoreDurablePins = async short => { assert.equal(short.id,record.id); f.effects.push(['repair-durable',short.id]); };
    await f.worker.reconcile();
    assert.equal(checked.includes(descriptor.derivatives.cid),false);
    assert.deepEqual(f.effects, missing && missing !== descriptor.derivatives.cid ? [['repair-durable',record.id]] : []);
    assert.deepEqual(f.results,[[record.id,'checked']]); await f.worker.onModuleDestroy();
  }
  const f = workerFixture([item(descriptor.id,structuredClone(descriptor))], {retirements:{get:async()=>{throw new Error('ledger unavailable');}}});
  await f.worker.reconcile(); assert.deepEqual(f.effects,[]); assert.deepEqual(f.results,[[descriptor.id,'failed']]);
  await f.worker.onModuleDestroy();
});

test('publication recovery reuses the journal and separates unknown or reverted outcomes', async (t) => {
  for (const status of [
    undefined,
    'queued',
    'signed',
    'confirmed',
    'reconciled',
    'reverted',
    'cancelled',
  ])
    await t.test(String(status), async () => {
      const f = workerFixture([item('pending', { publication: 'pending' })], {
        job: status ? { status } : undefined,
      });
      await f.worker.reconcile();
      assert.deepEqual(
        f.effects,
        status === undefined
          ? [['pin', 'pending'], ['enqueue', 'pending']]
          : ['confirmed', 'reconciled'].includes(status)
            ? [['project', 'pending']]
            : [],
      );
      assert.equal(
        f.results[0][1],
        ['cancelled', 'reverted'].includes(status)
          ? 'reconciliation_required'
          : 'publication_pending',
      );
    });
  const f = workerFixture([item('missing')], { video: () => undefined });
  await f.worker.reconcile();
  assert.deepEqual(f.effects, []);
  assert.equal(f.results[0][1], 'reconciliation_required');
});

test('storage, identity, policy, shutdown and lease failures cannot cause stale repair or deletion', async (t) => {
  await t.test('unavailable pin check', async () => {
    const f = workerFixture([item('a')]);
    f.media.pinned = async () => {
      throw new Error('Unavailable');
    };
    await f.worker.reconcile();
    assert.deepEqual(f.effects, []);
    assert.equal(f.results[0][1], 'failed');
  });
  await t.test('wrong chain identity', async () => {
    const f = workerFixture([item('a')], {
      video: () => ({ creator: 'ak_other', cid: 'bafya', size: 10 }),
    });
    await f.worker.reconcile();
    assert.deepEqual(f.effects, []);
    assert.equal(f.results[0][1], 'failed');
  });
  await t.test('review revoked during pin check', async () => {
    const record = item('a');
    const f = workerFixture([record]);
    f.media.pinned = async () => {
      record.moderation = 'rejected';
      return false;
    };
    await f.worker.reconcile();
    assert.deepEqual(f.effects, []);
  });
  await t.test('lease replaced during pin check', async () => {
    const f = workerFixture([item('a')]);
    f.media.pinned = async () => {
      f.jobs.renew = async () => false;
      return false;
    };
    await f.worker.reconcile();
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.results, []);
  });
  await t.test('shutdown while node read is in flight', async () => {
    const f = workerFixture([item('a')]);
    let finish;
    f.chain.read = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const work = f.worker.reconcile();
    while (!finish) await pause(1);
    const stop = f.worker.onModuleDestroy();
    finish({ creator: 'ak_creator', cid: 'bafya', size: 10 });
    await work;
    await stop;
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.results, []);
  });
});

test(
  'durable lifecycle PostgreSQL queue: bounded claims, generation fences, locked expiry and killed-worker recovery',
  { skip: !process.env.SHORTS_TEST_PG_URL, timeout: 60000 },
  async (t) => {
    const url = process.env.SHORTS_TEST_PG_URL;
    if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname))
      throw new Error('Isolated loopback PostgreSQL required');
    const schema = `shorts_lifecycle_${randomUUID().replaceAll('-', '')}`;
    const admin = await new DataSource({ type: 'postgres', url }).initialize();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const options = {
      type: 'postgres',
      url,
      extra: { options: `-c search_path=${schema}`, max: 4 },
    };
    const a = await new DataSource(options).initialize(),
      b = await new DataSource(options).initialize();
    t.after(async () => {
      await a.destroy();
      await b.destroy();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.destroy();
    });
    const migration = new ShortsLifecycle();
    await new ShortsMetadata().up(a);
    await a.query(`INSERT INTO shorts_runtime VALUES($1,$2,$3,50,5)`, [
      scope.network,
      scope.contract,
      hash,
    ]);
    const insert = async (id) =>
      a.query(
        'INSERT INTO shorts_content(network,contract,id,creator,created_at,body) VALUES($1,$2,$3,$4,1,$5)',
        [scope.network, scope.contract, id, 'ak_creator', item(id)],
      );
    await migration.up(a);
    for (let i = 0; i < 125; i++)
      await insert(`short${String(i).padStart(3, '0')}`);
    await new ShortsMediaAdmission().up(a);
    const jobs = new ShortsLifecycleJobsService(a),
      other = new ShortsLifecycleJobsService(b);
    await jobs.verify(scope, hash);
    await assert.rejects(jobs.verify(scope, 'b'.repeat(64)), /mismatch/);
    await t.test(
      'atomic concurrent claims include the complete catalog',
      async () => {
        const ids = new Set();
        for (let n = 0; n < 25; n++) {
          const claims = await Promise.all(
            Array.from({ length: 5 }, (_, i) =>
              (i % 2 ? jobs : other).claim(scope),
            ),
          );
          for (const c of claims) {
            assert.ok(c);
            assert.ok(!ids.has(c.id));
            ids.add(c.id);
            assert.equal(await jobs.settle(scope, c, 'checked'), true);
          }
        }
        assert.equal(ids.size, 125);
        assert.equal(await jobs.claim(scope), undefined);
        const health = await jobs.health(scope);
        assert.equal(health.total, 125);
        assert.equal(health.due, 0);
        assert.equal(health.active, 0);
        assert.ok(health.lastCheckedAt);
        assert.deepEqual(
          await jobs.health({ ...scope, contract: 'ct_absent' }),
          {
            total: 0,
            active: 0,
            due: 0,
            failed: 0,
            capacityWaiting: 0,
            retentionPending: 0,
            reconciliationRequired: 0,
            oldestDueSeconds: 0,
            lastCheckedAt: null,
          },
        );
        const [{ n }] = await a.query(
          "SELECT count(*) AS n FROM shorts_lifecycle_jobs WHERE result='checked' AND checked_at IS NOT NULL",
        );
        assert.equal(Number(n), 125);
        assert.equal(
          await other.claim({ ...scope, contract: 'ct_other' }),
          undefined,
        );
      },
    );
    await t.test('a restarted lifecycle automatically approves clean evidence and resumes saved intent without a human', async () => {
      const { ShortsMetadataService } = require('./shorts-metadata.service');
      const { ShortsRecordsService } = require('./shorts-records.service');
      const { visualEvidence } = require('./testing/visual-evidence.cjs');
      const record = item('automatic-intent', { publication: 'pending', moderation: 'pending' });
      record.safety = visualEvidence(record);
      await a.query('INSERT INTO shorts_content(network,contract,id,creator,created_at,body) VALUES($1,$2,$3,$4,1,$5)',
        [scope.network, scope.contract, record.id, record.creator, record]);
      const draft = item('automatic-private-draft', { publication: undefined, moderation: 'pending' });
      draft.safety = visualEvidence(draft);
      await a.query('INSERT INTO shorts_content(network,contract,id,creator,created_at,body) VALUES($1,$2,$3,$4,1,$5)',
        [scope.network, scope.contract, draft.id, draft.creator, draft]);
      const fixture = workerFixture([record, draft], { video: () => undefined });
      const records = new ShortsRecordsService(fixture.chain, new ShortsMetadataService(b));
      const service = new ShortsService(fixture.chain, fixture.media, { counters: async () => ({ views: 0 }) },
        undefined, undefined, undefined, undefined, records, fixture.shorts.publisher);
      const worker = new ShortsHostedHostingService(fixture.chain, fixture.media, service, records, other);
      await worker.reconcile(); await worker.onModuleDestroy();
      const saved = await records.get(record.id);
      assert.equal(saved.moderation, 'approved'); assert.equal(saved.publication, 'pending');
      assert.equal(saved.automaticApproval.sourceSha256, record.original.sha256);
      assert.deepEqual(fixture.effects, [['pin', record.id], ['enqueue', record.id]]);
      const privateDraft = await records.get(draft.id);
      assert.equal(privateDraft.moderation, 'approved');
      assert.equal(privateDraft.publication, undefined, 'approval does not publish an unrequested draft');
      const [job] = await b.query('SELECT result,attempts,lease_token FROM shorts_lifecycle_jobs WHERE id=$1', [record.id]);
      assert.equal(job.result, 'publication_pending'); assert.equal(job.attempts, 0); assert.equal(job.lease_token, null);
      await b.query('DELETE FROM shorts_content WHERE id=ANY($1)', [[record.id, draft.id]]);
    });
    await t.test('approval wakes saved publication immediately after the creator and worker restart', async () => {
      const { ShortsMetadataService } = require('./shorts-metadata.service');
      const { ShortsRecordsService } = require('./shorts-records.service');
      const record = item('review-intent', { publication: undefined, moderation: 'pending' });
      await a.query('INSERT INTO shorts_content(network,contract,id,creator,created_at,body) VALUES($1,$2,$3,$4,1,$5)',
        [scope.network, scope.contract, record.id, record.creator, record]);
      const fixture = workerFixture([record], { video: () => undefined });
      fixture.chain.address = value => value;
      const records = new ShortsRecordsService(fixture.chain, new ShortsMetadataService(a));
      const service = new ShortsService(fixture.chain, fixture.media, { counters: async () => ({ views: 0 }) },
        undefined, undefined, undefined, undefined, records, fixture.shorts.publisher);
      assert.equal((await service.publish(record.creator, record.id)).publicationRequest, 'reviewing');
      const worker = new ShortsHostedHostingService(fixture.chain, fixture.media, fixture.shorts, records, jobs);
      await worker.reconcile(); await worker.onModuleDestroy();
      assert.deepEqual(fixture.effects, []);
      assert.equal(await jobs.claim(scope), undefined, 'review wait is parked');
      // New service and DB connection model a restart with no browser or process state.
      const reopened = new ShortsRecordsService(fixture.chain, new ShortsMetadataService(b));
      const restarted = new ShortsService(fixture.chain, fixture.media, { counters: async () => ({ views: 0 }) },
        undefined, undefined, undefined, undefined, reopened, fixture.shorts.publisher);
      assert.equal((await restarted.publication(record.creator, record.id)).publicationRequest, 'reviewing');
      await restarted.moderate(record.id, true, 'Approved review', undefined, false, 'ak_operator');
      const claim = await other.claim(scope);
      assert.equal(claim.id, record.id, 'approval wakes the job without its five-minute backoff');
      assert.equal(await other.settle(scope, claim, 'publication_pending'), true);
      await b.query("UPDATE shorts_lifecycle_jobs SET next_at=clock_timestamp() WHERE id=$1", [record.id]);
      const resumed = new ShortsHostedHostingService(fixture.chain, fixture.media, fixture.shorts, reopened, other);
      await resumed.reconcile(); await resumed.onModuleDestroy();
      assert.deepEqual(fixture.effects, [['pin', record.id], ['enqueue', record.id]]);
      assert.equal((await reopened.get(record.id)).publication, 'pending');
      await b.query("DELETE FROM shorts_content WHERE id=$1", [record.id]);
    });
    await t.test(
      'changes enqueue atomically and invalidate stale generations while unrelated report fields do not',
      async () => {
        await insert('new');
        const old = await jobs.claim(scope);
        assert.equal((await jobs.health(scope)).active, 1);
        await a.query(
          "UPDATE shorts_content SET body=jsonb_set(body,'{reports}','1') WHERE id='new'",
        );
        assert.equal(await jobs.renew(scope, old), true);
        await a.query(
          "UPDATE shorts_content SET body=jsonb_set(body,'{moderation}','\"rejected\"') WHERE id='new'",
        );
        assert.equal(await jobs.settle(scope, old, 'checked'), false);
        assert.equal(await jobs.renew(scope, old), false);
        const current = await other.claim(scope);
        assert.equal(current.id, old.id);
        assert.equal(current.generation, '2');
        assert.equal(current.fence, '2');
        assert.equal(await other.settle(scope, current, 'failed'), true);
        assert.equal(await jobs.claim(scope), undefined);
        const [row] = await a.query(
          "SELECT attempts,next_at>clock_timestamp() AS delayed FROM shorts_lifecycle_jobs WHERE id='new'",
        );
        assert.equal(row.attempts, 1);
        assert.equal(row.delayed, true);
        assert.equal((await jobs.health(scope)).failed, 1);
        await a.query(
          "UPDATE shorts_lifecycle_jobs SET next_at=clock_timestamp()+interval '1 hour' WHERE id='new'",
        );
        const q = a.createQueryRunner();
        await q.connect();
        await q.startTransaction();
        await q.query(
          "UPDATE shorts_content SET body=jsonb_set(body,'{moderation}','\"approved\"') WHERE id='new'",
        );
        await q.rollbackTransaction();
        await q.release();
        assert.equal(await jobs.claim(scope), undefined);
        await a.query(
          "UPDATE shorts_lifecycle_jobs SET next_at=clock_timestamp()-interval '30 seconds',result='retention_pending' WHERE id='short000'",
        );
        await a.query(
          "UPDATE shorts_lifecycle_jobs SET result='reconciliation_required' WHERE id='short001'",
        );
        const health = await jobs.health(scope);
        assert.equal(health.due, 1);
        assert.equal(health.retentionPending, 1);
        assert.equal(health.reconciliationRequired, 1);
        assert.ok(health.oldestDueSeconds >= 30);
        await jobs.settle(scope, await jobs.claim(scope), 'checked');
      },
    );
    await t.test(
      'renew and completion evaluate expiry after a blocking row lock',
      async () => {
        for (const action of ['renew', 'settle']) {
          const id = `locked${action}`;
          await insert(id);
          const claim = await jobs.claim(scope, 1000);
          const q = b.createQueryRunner();
          await q.connect();
          await q.startTransaction();
          await q.query(
            'SELECT id FROM shorts_lifecycle_jobs WHERE id=$1 FOR UPDATE',
            [id],
          );
          const pending =
            action === 'renew'
              ? jobs.renew(scope, claim)
              : jobs.settle(scope, claim, 'checked');
          await pause(1150);
          await q.commitTransaction();
          await q.release();
          assert.equal(await pending, false);
          const replacement = await other.claim(scope);
          assert.equal(replacement.id, id);
          assert.equal(replacement.fence, '2');
          await other.settle(scope, replacement, 'checked');
        }
      },
    );
    await t.test('retry inspection preserves its live generation during IO and rejects superseded evidence', async t => {
      const { ShortsMetadataService } = require('./shorts-metadata.service');
      const { ShortsRecordsService } = require('./shorts-records.service');
      const { ShortsDatabaseService } = require('./shorts-database.service');
      const db = new ShortsDatabaseService(a); await db.onModuleInit(); t.after(() => db.onModuleDestroy());
      const metadata = new ShortsMetadataService(db), boundedJobs = new ShortsLifecycleJobsService(db);
      const chain = { release: { network: 'ae_uat', contract: scope.contract  }, state: { contract: scope.contract } }, records = new ShortsRecordsService(chain, metadata);
      for (const mode of ['success', 'review', 'cancel', 'locked-cancel']) {
        const id = 'retry-' + mode;
        const short = item(id, { publication: 'pending', moderation: 'pending', safety: undefined,
          title: 'Fixture', topic: 'Art' });
        await a.query('INSERT INTO shorts_content(network,contract,id,creator,created_at,body) VALUES($1,$2,$3,$4,1,$5)',
          [scope.network, scope.contract, id, 'ak_creator', short]);
        const claim = await boundedJobs.claim(scope); assert.equal(claim.id, id);
        const entered = gate(), finish = gate(), stop = new AbortController();
        const media = { async rescan(_short, signal) { assert.equal(signal, stop.signal); entered.resolve(); await finish.promise;
          return { status: 'no_flags', checkedAt: Date.now(), reason: 'Owned fixture' }; } };
        const service = new ShortsService(chain, media, undefined, undefined, undefined, undefined, undefined, records);
        const operation = service.retryInspection(id, stop.signal);
        const outcome = mode === 'success' ? operation : assert.rejects(operation);
        await entered.promise;
        assert.equal(await boundedJobs.renew(scope, claim), true, 'retry must not invalidate its own lease before scanning');
        let q;
        if (mode === 'review') await metadata.change(scope, id, r => { r.moderation = 'rejected'; r.reviewReason = 'New decision'; });
        if (mode === 'cancel') stop.abort();
        if (mode === 'locked-cancel') {
          q = b.createQueryRunner(); await q.connect(); await q.startTransaction();
          await q.query('SELECT id FROM shorts_content WHERE id=$1 FOR UPDATE', [id]);
        }
        try {
          finish.resolve();
          if (q) { await pause(35); stop.abort(); await q.commitTransaction(); }
          await outcome;
        } finally { if (q) { if (q.isTransactionActive) await q.rollbackTransaction(); await q.release(); } }
        const saved = await records.get(id);
        if (mode === 'success') {
          assert.equal(saved.safety.status, 'no_flags'); assert.equal(saved.moderation, 'pending');
          assert.equal(await boundedJobs.renew(scope, claim), false, 'final evidence deliberately schedules a new generation');
        } else {
          assert.equal(saved.safety, undefined);
          assert.equal(saved.moderation, mode === 'review' ? 'rejected' : 'pending');
        }
        await a.query("UPDATE shorts_lifecycle_jobs SET next_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [id]);
      }
    });
    await t.test(
      'SIGKILL leaves a claim recoverable by another database pool',
      async () => {
        await insert('killed');
        const code = `const {DataSource}=require('typeorm');const {ShortsLifecycleJobsService}=require('./src/shorts/shorts-lifecycle-jobs.service');(async()=>{const db=await new DataSource(JSON.parse(process.env.SHORTS_CHILD_DB)).initialize();const c=await new ShortsLifecycleJobsService(db).claim(JSON.parse(process.env.SHORTS_CHILD_SCOPE),1000);process.stdout.write(JSON.stringify(c)+'\\n');setInterval(()=>{},1000);})().catch(e=>{process.stderr.write(e.message);process.exit(1);});`;
        const child = spawn(
          process.execPath,
          [
            '-r',
            'ts-node/register',
            '-r',
            'tsconfig-paths/register',
            '-e',
            code,
          ],
          {
            env: {
              ...process.env,
              SHORTS_CHILD_DB: JSON.stringify(options),
              SHORTS_CHILD_SCOPE: JSON.stringify(scope),
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        t.after(() => child.kill('SIGKILL'));
        let stderr = '';
        child.stderr.on('data', (b) => {
          stderr += b.toString();
        });
        const claim = await new Promise((resolve, reject) => {
          let data = '';
          child.stdout.on('data', (b) => {
            data += b.toString();
            if (data.includes('\n')) resolve(JSON.parse(data.split('\n')[0]));
          });
          child.once('exit', (code) =>
            reject(new Error(`child ${code}: ${stderr}`)),
          );
        });
        assert.equal(claim.id, 'killed');
        child.kill('SIGKILL');
        await new Promise((resolve) => child.once('exit', resolve));
        await pause(1150);
        const replacement = await other.claim(scope);
        assert.equal(replacement.id, 'killed');
        assert.equal(replacement.fence, '2');
        assert.equal(await jobs.settle(scope, claim, 'checked'), false);
        await other.settle(scope, replacement, 'checked');
      },
    );
    await t.test(
      'delete cascades and rollback removes only lifecycle schema',
      async () => {
        await a.query("DELETE FROM shorts_content WHERE id='killed'");
        assert.equal(
          (
            await a.query(
              "SELECT id FROM shorts_lifecycle_jobs WHERE id='killed'",
            )
          ).length,
          0,
        );
        await migration.down(a);
        assert.equal(
          (await a.query('SELECT count(*) FROM shorts_content'))[0].count,
          '132',
        );
        await migration.up(a);
        assert.equal(
          (await a.query('SELECT count(*) FROM shorts_lifecycle_jobs'))[0]
            .count,
          '0',
        );
      },
    );
  },
);

test('targeted pin inspection rejects ambiguous errors and bounded-body failures', async (t) => {
  const media = new ShortsMediaService({});
  let reply = () =>
    new Response(JSON.stringify({ Keys: { bafyone: { Type: 'recursive' } } }));
  t.mock.method(media, 'ipfsFetch', async (path, options) => {
    assert.equal(path, 'pin/ls?arg=bafyone&type=recursive');
    assert.ok(options.signal);
    return reply();
  });
  assert.equal(await media.pinned('bafyone'), true);
  reply = () =>
    new Response(
      JSON.stringify({ Code: 0, Message: "path 'bafyone' is not pinned" }),
      { status: 500 },
    );
  assert.equal(await media.pinned('bafyone'), false);
  for (const value of [
    { Code: 0, Message: 'node unavailable' },
    { Keys: { bafyother: { Type: 'recursive' } } },
    { Keys: { bafyone: { Type: 'indirect' } } },
    {},
  ]) {
    reply = () =>
      new Response(JSON.stringify(value), {
        status: value.Code === 0 ? 500 : 200,
      });
    await assert.rejects(media.pinned('bafyone'), /inspect/);
  }
  reply = () => new Response('x'.repeat(16385));
  await assert.rejects(media.pinned('bafyone'), /too large/);
  reply = () => new Response('{}', { headers: { 'content-length': '20000' } });
  await assert.rejects(media.pinned('bafyone'), /too large/);
  await assert.rejects(media.pinned('bad/cid'), /Invalid/);
  for (let i = 0; i < 300; i++) media.rememberPin(`cid${i}`);
  assert.equal(media.pinnedCids.size, 256);
});

test(
  'real offline Kubo reports absent, pinned and removed package identity without full inventory',
  { skip: !process.env.SHORTS_TEST_IPFS_API && !process.env.SHORTS_TEST_KUBO_API, timeout: 30000 },
  async (t) => {
    const saved = process.env.SHORTS_IPFS_API;
    process.env.SHORTS_IPFS_API = process.env.SHORTS_TEST_IPFS_API || process.env.SHORTS_TEST_KUBO_API;
    t.after(() => {
      if (saved === undefined) delete process.env.SHORTS_IPFS_API;
      else process.env.SHORTS_IPFS_API = saved;
    });
    const media = new ShortsMediaService({});
    const {mkdtemp, writeFile, rm} = require('node:fs/promises');
    const {join} = require('node:path');
    const dir = await mkdtemp(join(require('node:os').tmpdir(),'shorts-pin-'));
    t.after(() => rm(dir,{recursive:true,force:true}));
    const bytes = Buffer.from(randomUUID()), path = join(dir,'owned.mp4');
    await writeFile(path,bytes);
    const file = {path, bytes:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex')};
    const cid = await new ShortsPackageService().originalCid(file), signal = new AbortController().signal;
    assert.equal(await media.pinned(cid), false);
    assert.equal(await media.addFiles([{...file,name:'original.mp4'}],false,signal,item('owned'),cid,'original'), cid);
    t.after(() => media.unpin(cid));
    assert.equal(await media.pinned(cid), true);
    await media.verifyPinnedBytes(cid,undefined,file,signal);
    await media.unpin(cid);
    assert.equal(await media.pinned(cid), false);
  },
);

test('lifecycle monitoring authenticates an operator before reading private queue health', async () => {
  let reads = 0;
  const jobs = {
    health: async (value) => {
      assert.deepEqual(value, scope);
      reads++;
      return { due: 3 };
    },
  };
  const auth = {
    operator: async (token) => {
      if (token !== 'operator-session') throw new Error('Operator required');
    },
  };
  const shorts = { chain: { release: { network: 'ae_uat', contract: scope.contract  }, state: { contract: scope.contract } } };
  const controller = new ShortsController(shorts, auth, {}, jobs);
  await assert.rejects(
    controller.lifecycleHealth('creator-session'),
    /Operator required/,
  );
  assert.equal(reads, 0);
  assert.deepEqual(await controller.lifecycleHealth('operator-session'), {
    due: 3,
  });
  assert.equal(reads, 1);
  await assert.rejects(
    new ShortsController(shorts, auth, {}).lifecycleHealth('operator-session'),
    { status: 503 },
  );
});


function gate() {
  let resolve; const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
async function stalledPin(t) {
  const { createServer } = require('node:http');
  const entered = gate(), closed = gate();
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }); res.write('{');
    entered.resolve(); res.on('close', closed.resolve);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const media = new ShortsMediaService({}, {});
  media.api = `http://127.0.0.1:${server.address().port}/api/v0`;
  media.ipfsHeaders = async () => new Headers();
  return { media, entered, closed };
}

test('lifecycle shutdown cancels an active IPFS pin lookup and leaves its claim recoverable', { timeout: 5000 }, async t => {
  const io = await stalledPin(t), f = workerFixture([item('a')]);
  f.media.pin = io.media.pin.bind(io.media);
  const work = f.worker.reconcile(); await io.entered.promise;
  await f.worker.onModuleDestroy(); await work; await io.closed.promise;
  assert.deepEqual(f.results, []); assert.equal(io.media.hasPin(item('a').cid), false);
});

test('failed renewal and whole-job deadline cancel IPFS work even while the process stays up', { timeout: 5000 }, async t => {
  for (const reason of ['renewal', 'deadline']) await t.test(reason, async t => {
    const io = await stalledPin(t), f = workerFixture([item('a')], {
      limits: { attemptMs: reason === 'deadline' ? 180 : 1000, leaseMs: 700, renewMs: 30 },
    });
    f.media.pin = io.media.pin.bind(io.media);
    const work = f.worker.reconcile(); await io.entered.promise;
    if (reason === 'renewal') f.jobs.renew = async () => false;
    await work; await io.closed.promise;
    assert.deepEqual(f.results, []); assert.equal(io.media.hasPin(item('a').cid), false);
    await f.worker.onModuleDestroy();
  });
});

test('lease expiry closes media IO but a late renewal drains before releasing the running operation', { timeout: 5000 }, async t => {
  const io = await stalledPin(t), entered = gate(), finish = gate(); let finished = false;
  const f = workerFixture([item('a')], {
    limits: { attemptMs: 1500, leaseMs: 150, renewMs: 30 },
  });
  f.media.pin = io.media.pin.bind(io.media);
  const work = f.worker.reconcile().then(() => { finished = true; }); await io.entered.promise;
  f.jobs.renew = async () => { entered.resolve(); await finish.promise; return true; };
  await entered.promise; await io.closed.promise; assert.equal(finished, false);
  finish.resolve(); await work;
  assert.deepEqual(f.results, []); await f.worker.onModuleDestroy();
});

test('failed private original read prevents all IPFS writes', async () => {
  const media = new ShortsMediaService({}, { withOriginal: async () => { throw new Error('Missing source'); } }, {chain:{release:scope,state:scope}});
  media.pinned = async () => false;
  media.addFiles = () => assert.fail('No bytes should be written');
  await assert.rejects(media.pin(item('a')), /Missing source/);
});

test('job cancellation reaches private original reads and prevents moderation IO', async () => {
  const started = gate(); let scans = 0;
  const media = new ShortsMediaService({ async scan() { scans++; } }, {
    async withOriginal(_scope, _short, _work, signal) {
      started.resolve(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  }, { chain: { release: { network: 'ae_uat', contract: 'ct_fixture'  }, state: { contract: 'ct_fixture' } } });
  const stop = new AbortController(), result = media.rescan(item('a', { publication: 'pending' }), stop.signal);
  const rejected = assert.rejects(result); await started.promise; stop.abort(); await rejected; assert.equal(scans, 0);
});

test('cancelled, expired or revoked preparation cannot enqueue a publisher request', async t => {
  for (const mode of ['shutdown', 'lease', 'revocation']) await t.test(mode, async () => {
    const record = item('a', { publication: 'pending' }), f = workerFixture([record]);
    f.media.pin = async () => {
      if (mode === 'shutdown') f.worker.shutdown.abort();
      if (mode === 'lease') f.jobs.renew = async () => false;
      if (mode === 'revocation') record.moderation = 'rejected';
    };
    await f.worker.reconcile();
    assert.equal(f.effects.some(([effect]) => effect === 'enqueue'), false);
    assert.equal(record.publication, 'pending');
    await f.worker.onModuleDestroy();
  });
});

test('creator requests acknowledge durable intent without storage, node IO or the local mutation queue', async () => {
  const record = item('a', { publication: undefined }); let changes = 0, code;
  const records = { shared: true, async get() { return structuredClone(record); }, async change(_id, update) { changes++; update(record); return structuredClone(record); } };
  const no = () => assert.fail('Request must not perform expensive work');
  const media = { safety: { demoAutoApprove: false }, pin: no };
  const service = new ShortsService({ address: value => value, serial: no, read: no, write: no }, media,
    { counters: async () => ({ views: 0 }) }, undefined, undefined, undefined, undefined, records,
    { enqueue: no, async status() {} });
  const controller = new ShortsController(service, { authenticate: async () => record.creator }, {});
  const result = await controller.publish('session', record.id, { status: value => { code = value; } });
  assert.equal(code, 202); assert.equal(result.publicationPending, true);
  assert.equal(result.publicationRequest, 'preparing'); assert.equal(result.publicationStatus, 'draft');
  assert.equal(changes, 1);
  await service.publish(record.creator, record.id);
  assert.equal(changes, 1, 'retry must not rewrite or reschedule accepted intent');
  await assert.rejects(service.publish('ak_other', record.id), /Only the creator/);
  record.moderation = 'rejected';
  await assert.rejects(service.publish(record.creator, record.id), { status: 403 });
  const saved = await service.publication(record.creator, record.id);
  assert.equal(saved.publicationPending, true); assert.notEqual(saved.status, 'active');
});

test('review-pending publication is saved once, survives service restart and never bypasses approval', async () => {
  const record = item('reviewed', { publication: undefined, moderation: 'pending' });
  let changes = 0;
  const records = { shared: true, async get() { return structuredClone(record); }, async change(_id, update) { changes++; update(record); return structuredClone(record); } };
  const no = () => assert.fail('Review acknowledgement must not contact storage, chain or publisher');
  const create = () => new ShortsService({ address: value => value, read: no, write: no }, { safety: { demoAutoApprove: false }, pin: no },
    { counters: async () => ({ views: 0 }) }, undefined, undefined, undefined, undefined, records, { enqueue: no, status: no });
  const initial = await create().publication(record.creator, record.id);
  assert.equal(initial.publicationPending, false);
  assert.equal(initial.publicationRequest, undefined);
  const accepted = await create().publish(record.creator, record.id);
  assert.equal(accepted.publicationPending, true);
  assert.equal(accepted.publicationRequest, 'reviewing');
  assert.equal(accepted.publicationStatus, 'draft');
  const restarted = create();
  assert.equal((await restarted.publication(record.creator, record.id)).publicationRequest, 'reviewing');
  await restarted.publish(record.creator, record.id);
  assert.equal(changes, 1);
  const before = workerFixture([record]); await before.worker.reconcile(); await before.worker.onModuleDestroy();
  assert.deepEqual(before.effects, []);
  record.moderation = 'approved';
  const after = workerFixture([record], { video: () => undefined });
  await after.worker.reconcile(); await after.worker.onModuleDestroy();
  assert.deepEqual(after.effects, [['pin', record.id], ['enqueue', record.id]]);
  for (const denied of [{ moderation: 'rejected' }, { safety: { status: 'blocked' } }, { publication: 'withdrawn' }]) {
    const copy = { ...record, ...denied };
    const worker = workerFixture([copy]); await worker.worker.reconcile(); await worker.worker.onModuleDestroy();
    assert.deepEqual(worker.effects, []);
  }
  record.moderation = 'rejected';
  await assert.rejects(restarted.publish(record.creator, record.id), { status: 403 });
});

test('a delayed creator request cannot revert a concurrently confirmed publication to pending', async () => {
  const record = item('a', { publication: undefined });
  const records = {
    shared: true, async get() { return structuredClone(record); },
    async change(_id, update) {
      record.publication = 'published'; // Another operation commits while this request waits for its lock.
      update(record); return structuredClone(record);
    },
  };
  const service = new ShortsService({ address: value => value }, {}, {}, undefined, undefined, undefined, undefined, records,
    { async status() { throw new Error('Status connection lost after intent commit'); } });
  await assert.rejects(service.publish(record.creator, record.id), /Status connection lost/);
  assert.equal(record.publication, 'published');
});

test('publisher saturation skips all media work and keeps a normal pending retry', async () => {
  const f = workerFixture([item('a', { publication: 'pending' })]);
  f.shorts.publisher.capacity = async () => false;
  f.media.ensurePinned = () => assert.fail('Full signing queue must not read or upload media');
  await f.worker.reconcile(); await f.worker.onModuleDestroy();
  assert.deepEqual(f.effects, []); assert.deepEqual(f.results, [['a', 'publication_pending']]);
});

test('unknown publisher capacity fails closed and cannot start media work', async () => {
  const f = workerFixture([item('a', { publication: 'pending' })]);
  f.shorts.publisher.capacity = async () => { throw new Error('Capacity unavailable'); };
  f.media.ensurePinned = () => assert.fail('Unknown capacity must not start media work');
  await f.worker.reconcile(); await f.worker.onModuleDestroy();
  assert.deepEqual(f.effects, []); assert.deepEqual(f.results, [['a', 'failed']]);
});

test('existing adaptive pins verify each file and fail closed on ambiguous reads', async () => {
  const record = item('a'), media = new ShortsMediaService({}, {});
  const reads = [];
  media.pinned = async () => true;
  media.verifyPinnedBytes = async (cid, name) => reads.push([cid, name]);
  media.addFiles = () => assert.fail('A recursive pin should be reused');
  await media.ensurePinned(record);
  assert.equal(reads.length, record.files.length + 1);
  assert.deepEqual(reads[0], [record.cid, undefined]);
  media.verifyPinnedBytes = async () => { throw new Error('Hash mismatch'); };
  await assert.rejects(media.ensurePinned(record), /Hash mismatch/);
  media.pinned = async () => { throw new Error('Pin lookup unavailable'); };
  await assert.rejects(media.ensurePinned(record), /Pin lookup unavailable/);
});
