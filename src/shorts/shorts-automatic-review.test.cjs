const { test } = require('node:test');
const assert = require('node:assert/strict');
const { originalRecord } = require('./testing/original-record.cjs');
const { visualEvidence } = require('./testing/visual-evidence.cjs');
const { applyAutomaticApproval, canAutomaticallyApprove } = require('./shorts-automatic-review');
const { ShortsService } = require('./shorts.service');
function record() {
  const r = originalRecord('auto-review', { creator: 'ak_creator', title: 'QA', topic: 'Art', duration: 2, createdAt: 1, moderation: 'pending', publication: undefined, reports: 0, views: [] });
  r.safety = visualEvidence(r); return r;
}
function service(r) {
  const no = () => assert.fail('Approval must not sign, pin or call a node');
  let updates = 0;
  const records = { shared: true, get: async () => structuredClone(r), change: async (_id, update) => { updates++; update(r); return structuredClone(r); } };
  const api = new ShortsService({ address: value => value, read: no, write: no }, { safety: { demoAutoApprove: false }, pin: no }, { counters: async () => ({ views: 0 }) }, undefined, undefined, undefined, undefined, records, { status: async () => undefined, enqueue: no });
  return { api, records, updates: () => updates };
}
test('validated clean evidence automatically approves its exact original and records the decision', () => {
  const r = record(); assert.equal(applyAutomaticApproval(r), true);
  assert.equal(r.moderation, 'approved'); assert.match(r.reviewReason, /automatically/);
  assert.deepEqual(r.automaticApproval, { policy: 'visual-review-v1', evidenceHash: r.safety.evidenceHash, sourceSha256: r.original.sha256, at: r.automaticApproval.at });
  assert.ok(r.automaticApproval.at > 0); assert.equal(r.reviewHistory, undefined, 'does not impersonate an operator');
  const snapshot = structuredClone(r); assert.equal(applyAutomaticApproval(r), false); assert.deepEqual(r, snapshot);
});
test('a complete flagged scan approves restricted delivery and preserves its evidence', () => {
  const { officialContentPolicy, creatorContent } = require('./shorts-eligibility');
  for (const status of ['review','blocked']) {
    const r = record();
    r.safety = visualEvidence(r, status);
    assert.equal(applyAutomaticApproval(r), true);
    assert.equal(r.safety.status, status);
    assert.equal(r.automaticApproval.policy, 'nsfw-viewer-v1');
    assert.equal(creatorContent(r).nsfw, true);
    assert.equal(officialContentPolicy(r).publish, true);
    assert.equal(officialContentPolicy({...r,adminHidden:true}).serve, false);
    r.safety.evidenceHash = 'b'.repeat(64);
    assert.equal(officialContentPolicy(r).serve, false);
  }
});
test('incomplete, mismatched and explicitly restricted videos cannot be automatically approved', async t => {
  const cases = {
    failed: r => { r.safety.status = 'error'; },
    missing: r => { delete r.safety; },
    incomplete: r => { r.safety.frames = r.safety.frames.slice(0, 2); r.safety.frameCount = 2; },
    mismatched: r => { r.safety.sourceSha256 = 'f'.repeat(64); },
    forgedDecision: r => { r.safety.frames[0].nsfwScore = 0.9; },
    malformedPolicy: r => { r.safety.policy = 'unknown'; },
    rejected: r => { r.moderation = 'rejected'; },
    withdrawn: r => { r.publication = 'withdrawn'; },
    explicitRejection: r => { r.reviewHistory = [{ approved: false, at: Date.now(), reason: 'Restricted', operator: 'ak_operator', topic: 'Art' }]; },
  };
  for (const [name, mutate] of Object.entries(cases)) await t.test(name, () => {
    const r = record(); mutate(r); const before = structuredClone(r);
    assert.equal(canAutomaticallyApprove(r), false); assert.equal(applyAutomaticApproval(r), false); assert.deepEqual(r, before);
  });
});
test('one creator request approves a clean scan and saves publication without another approval action', async () => {
  const r = record(), f = service(r);
  await assert.rejects(f.api.publish('ak_other', r.id), /Only the creator/); assert.equal(f.updates(), 0);
  const saved = await f.api.publish(r.creator, r.id);
  assert.equal(r.moderation, 'approved'); assert.equal(r.publication, 'pending');
  assert.equal(saved.publicationRequest, 'preparing'); assert.equal(saved.publicationPending, true);
  await f.api.publish(r.creator, r.id); assert.equal(f.updates(), 2, 'approval and saved intent are idempotent');
});
test('a moderation change between reading and writing cannot be overwritten by automatic approval', async () => {
  const r = record(), f = service(r), change = f.records.change;
  f.records.change = async (id, update) => { r.moderation = 'rejected'; return change(id, update); };
  assert.equal(await f.api.approveAutomaticInspection(r.id), false);
  assert.equal(r.moderation, 'rejected'); assert.equal(r.automaticApproval, undefined);
});
test('a completed retry or rescan approves clean evidence without an operator', async t => {
  for (const method of ['retryInspection', 'rescan']) await t.test(method, async () => {
    const r = record(), clean = structuredClone(r.safety); r.safety = { status: 'error', checkedAt: 1 };
    const f = service(r); f.api.media.rescan = async () => clean;
    await f.api[method](r.id); assert.equal(r.moderation, 'approved'); assert.equal(r.automaticApproval.evidenceHash, clean.evidenceHash);
  });
});
