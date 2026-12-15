const { test } = require('node:test');
const assert = require('node:assert/strict');
const { encode, decode, Encoding } = require('@aeternity/aepp-sdk');
const { shortsRelease, assertActiveShortsContract, loadShortsArtifact, storageRelease, loadShortsRelease } = require('./shorts-release');
const { shortsContractPolicy } = require('./shorts-contract-policy');
const manifest = require('./releases/mainnet/successor.json');
const release = shortsRelease(manifest);
const env = { AE_NETWORK_ID: 'ae_mainnet' };
const status = {
  schema: 2n, importing: false, import_started: true, frozen: false, abandoned: false,
  reserved_source: encode(decode(release.previousContract), Encoding.AccountAddress),
};

test('only the pinned, fully imported deployment can retain the original namespace', async () => {
  const previous = storageRelease(release);
  assert.equal(previous.contract, manifest.previousContract);
  assert.equal(previous.sourceHash, manifest.previousArtifact.sourceHash);
  assert.equal(previous.previousContract, null);
  assert.deepEqual(await loadShortsRelease({ ...env, SHORTS_DEPLOYMENT_JSON: JSON.stringify(manifest) }), release);
  for (const current of [previous, release]) {
    assert.equal((await loadShortsArtifact(current, env)).bytecodeHash, current.bytecodeHash);
  }
  assert.doesNotThrow(() => assertActiveShortsContract(status, release));
  for (const patch of [{ importing: true }, { import_started: false }, { abandoned: true },
    { frozen: true }, { reserved_source: undefined }, { reserved_source: release.contract }])
    assert.throws(() => assertActiveShortsContract({ ...status, ...patch }, release));
  for (const patch of [{ previousContract: null }, { storage: undefined }, { previousArtifact: {} },
    { contract: release.previousContract }, { network: 'ae_uat' }, { sourceHash: previous.sourceHash }])
    assert.throws(() => shortsRelease({ ...manifest, ...patch }));
});

test('missing on-chain size is valid only for the verified successor interface', () => {
  const config = {
    operator: release.operator, max_comment_chars: 280, max_comment_bytes: 1120, comment_cooldown: 1,
    publishing_enabled: true, likes_enabled: true, comments_enabled: true,
  };
  assert.equal(shortsContractPolicy([config, 1n], 2, release.aciHash).maxVideoBytes, 300000000);
  assert.throws(() => shortsContractPolicy([config, 1n], 2, release.previousArtifact.aciHash));
  assert.throws(() => shortsContractPolicy([{ ...config, max_video_bytes: 100000000 }, 1n], 2, release.aciHash));
});

test('public signing and existing private media bind to distinct verified identities', async () => {
  const { shortsRuntimeScope, shortsStorageScope, shortsStorageSourceHash } = require('./shorts-runtime-scope');
  const { publishingDeployment } = require('./shorts-publisher.config');
  const chain = { release, state: { contract: release.contract, sourceHash: release.sourceHash } };
  assert.equal(shortsRuntimeScope(chain).contract, release.contract);
  assert.equal(shortsStorageScope(chain).contract, release.previousContract);
  assert.equal(shortsStorageSourceHash(chain), release.previousArtifact.sourceHash);
  const publisher = await publishingDeployment({ ...env, SHORTS_DEPLOYMENT_JSON: JSON.stringify(manifest) });
  assert.equal(publisher.scope.contract, release.contract);
  assert.deepEqual(publisher.storage, release.storage);
});

test('mainnet switches only by exact bundled address and keeps the existing release by default', async () => {
  const selected = { ...env, SHORTS_MAINNET_CONTRACT: manifest.contract };
  assert.equal((await loadShortsRelease(env)).contract, manifest.previousContract);
  assert.deepEqual(await loadShortsRelease(selected), release);
  assert.equal((await loadShortsArtifact(release, selected)).bytecodeHash, manifest.bytecodeHash);
  for (const change of [{ AE_NETWORK_ID: 'ae_uat' }, { SHORTS_MAINNET_CONTRACT: 'unknown' },
    { SHORTS_DEPLOYMENT_JSON: JSON.stringify(manifest) }, { SHORTS_CONTRACT_ARTIFACT_JSON: '{}' }])
    await assert.rejects(loadShortsRelease({ ...selected, ...change }), /SHORTS_MAINNET_CONTRACT/);
});

test('fresh production selects the current interface with independent storage and no import', async () => {
  const production = require('./releases/mainnet/production.json');
  const selected = { ...env, SHORTS_MAINNET_CONTRACT: production.contract };
  const fresh = await loadShortsRelease(selected);
  assert.equal(fresh.contract, production.contract);
  assert.notEqual(fresh.operator, release.operator);
  assert.equal(fresh.previousContract, null);
  assert.equal(storageRelease(fresh), fresh);
  assert.equal((await loadShortsArtifact(fresh, selected)).bytecodeHash, release.bytecodeHash);
  assert.doesNotThrow(() => assertActiveShortsContract({ ...status, import_started: false, reserved_source: undefined }, fresh));
  assert.throws(() => assertActiveShortsContract(status, fresh));
  for (const patch of [{ operator: release.operator }, { previousContract: release.contract }, { storage: release.storage }, { network: 'ae_uat' }])
    assert.throws(() => shortsRelease({ ...production, ...patch }));
  for (const patch of [{ AE_NETWORK_ID: 'ae_uat' }, { SHORTS_DEPLOYMENT_JSON: '{}' }, { SHORTS_CONTRACT_ARTIFACT_JSON: '{}' }])
    await assert.rejects(loadShortsRelease({ ...selected, ...patch }), /SHORTS_MAINNET_CONTRACT/);
  const { publishingDeployment } = require('./shorts-publisher.config');
  const { shortsStorageScope, shortsStorageSourceHash } = require('./shorts-runtime-scope');
  const chain = { release: fresh, state: { contract: fresh.contract, sourceHash: fresh.sourceHash } };
  assert.equal(shortsStorageScope(chain).contract, fresh.contract);
  assert.equal(shortsStorageSourceHash(chain), fresh.sourceHash);
  assert.equal((await publishingDeployment(selected)).scope.contract, fresh.contract);
});
