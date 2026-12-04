const { fixtureValue } = require('./test-support/environment-values.cjs');
require('reflect-metadata');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {mkdtemp, writeFile, rm} = require('node:fs/promises');
const {join, resolve} = require('node:path');
const {tmpdir} = require('node:os');
const {execFileSync} = require('node:child_process');
const {shortsPublicConfig} = require('./shorts-public-config');
const {shortsConfigJson, shortsRelease, loadShortsRelease, loadShortsArtifact, shortsLikeMode} = require('./shorts-release');
const {publishingDeployment, shortsPublisherConfig} = require('./shorts-publisher.config');
const {releaseFixture} = require('./shorts-release.fixture.cjs');

const testnet = {AE_NETWORK_ID: 'ae_uat', ENABLE_SHORTS: 'true', SHORTS_TESTNET_MVP: '1', NODE_ENV: 'production'};

test('bundled release identities bind the shared free artifact for both explicit networks', async () => {
  const contracts = new Set();
  for (const network of ['ae_uat', 'ae_mainnet']) {
    const env = {AE_NETWORK_ID: network};
    const raw = await shortsPublicConfig('deployment', env);
    const release = shortsRelease(raw);
    assert.deepEqual(raw, release, 'Only public runtime identity fields belong in a release');
    assert.equal(release.network, network);
    assert.equal(release.previousContract, null);
    assert.equal(release.likeFeeAetto, '0');
    assert.equal(release.treasuryBps, 0);
    const artifact = await loadShortsArtifact(release, env);
    assert.equal(shortsLikeMode(release, artifact, {likeFeeAetto: '0'}), 'free');
    assert.deepEqual(Object.keys(artifact).sort(), ['aci', 'bytecode', 'bytecodeHash', 'compiler', 'likeMode', 'schemaVersion', 'sourceHash'].sort());
    contracts.add(release.contract);
  }
  assert.equal(contracts.size, 2, 'Mainnet and testnet must not share a contract address');
});

for (const network of ['ae_uat', 'ae_mainnet']) test(`API, setup and publisher use the same ${network} identity and policy without file variables`, async () => {
  const env = {...testnet, AE_NETWORK_ID: network, SHORTS_TESTNET_MVP: network === 'ae_uat' ? '1' : '0'};
  const release = await loadShortsRelease(env);
  const deployment = await publishingDeployment(env);
  const publisher = await shortsPublisherConfig({...env, SHORTS_OPERATOR_KEY_JSON: JSON.stringify({secretKey:'only-loaded-by-isolated-signer'})});
  assert.deepEqual(deployment.scope, {network, contract: release.contract});
  assert.deepEqual(publisher.policy, deployment.policy);
  assert.deepEqual(publisher.release, release);
  assert.equal(publisher.operator, release.operator);
  assert.equal(publisher.artifact.bytecodeHash, release.bytecodeHash);
  assert.deepEqual(deployment.policy, {
    ...require('./publisher-policy.example.json'),
    maxTransactionCost: network === 'ae_mainnet' ? '3000000000000000' : '2000000000000000',
  });
});

test('bundled selection requires an explicit supported network and rejects mixed testnet/mainnet settings', async () => {
  for (const network of [undefined, '', 'ae_dev', '../mainnet', 'toString', '__proto__']) {
    for (const kind of ['deployment', 'artifact', 'publishingPolicy'])
      await assert.rejects(shortsPublicConfig(kind, {AE_NETWORK_ID: network}), /AE_NETWORK_ID/);
  }
  assert.equal((await loadShortsRelease({AE_NETWORK_ID: 'ae_mainnet'})).network, 'ae_mainnet');
  assert.equal((await publishingDeployment({AE_NETWORK_ID: 'ae_mainnet'})).scope.network, 'ae_mainnet');
  await assert.rejects(shortsPublisherConfig({...testnet, AE_NETWORK_ID: 'ae_mainnet'}), /Testnet and demo settings cannot run on mainnet/);
});

test('explicit JSON overrides remain authoritative and never fall back after an error', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shorts-bundled-overrides-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const {release, artifact} = releaseFixture();
  const policy = {...require('./publisher-policy.example.json'), maxPending: 3};
  const env = {...testnet, SHORTS_DEPLOYMENT_JSON: fixtureValue(join(dir, 'release.json')),
    SHORTS_CONTRACT_ARTIFACT_JSON: fixtureValue(join(dir, 'artifact.json')), SHORTS_PUBLISHING_POLICY_JSON: fixtureValue(join(dir, 'policy.json'))};
  env.SHORTS_DEPLOYMENT_JSON = JSON.stringify(release);
  env.SHORTS_CONTRACT_ARTIFACT_JSON = JSON.stringify(artifact);
  env.SHORTS_PUBLISHING_POLICY_JSON = JSON.stringify(policy);
  assert.deepEqual(await loadShortsRelease(env), release);
  assert.deepEqual(await loadShortsArtifact(release, env), artifact);
  assert.deepEqual((await publishingDeployment(env)).policy, policy);
  await assert.rejects(loadShortsArtifact(release, {...env, SHORTS_CONTRACT_ARTIFACT_JSON: fixtureValue(undefined)}), /artifact/);
  await assert.rejects(loadShortsRelease({...env, AE_NETWORK_ID: 'ae_mainnet'}), /not supported/);
  await assert.rejects(loadShortsRelease({...env, SHORTS_DEPLOYMENT_JSON: fixtureValue(join(dir, 'absent.json'))}), /JSON/);
  await assert.rejects(loadShortsRelease({...env, SHORTS_DEPLOYMENT_JSON: fixtureValue('relative.json')}), /JSON/);
  env.SHORTS_PUBLISHING_POLICY_JSON = '{malformed';
  await assert.rejects(publishingDeployment(env), /JSON/);
});

test('production build contains public bundles and loads them independently of the working directory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shorts-bundled-dist-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const releaseModule = resolve(__dirname, '../../dist/shorts/shorts-release.js');
  const publisherModule = resolve(__dirname, '../../dist/shorts/shorts-publisher.config.js');
  const selectorModule = resolve(__dirname, '../../dist/shorts/shorts-public-config.js');
  const code = `
    const {loadShortsRelease, loadShortsArtifact, shortsConfigJson, shortsRelease} = require(${JSON.stringify(releaseModule)});
    const {publishingDeployment} = require(${JSON.stringify(publisherModule)});
    const {shortsPublicConfig} = require(${JSON.stringify(selectorModule)});
    (async () => {
      const env = {AE_NETWORK_ID: 'ae_uat'};
      const release = await loadShortsRelease(env);
      const artifact = await loadShortsArtifact(release, env);
      const deployment = await publishingDeployment(env);
      const mainnet = {AE_NETWORK_ID: 'ae_mainnet'};
      const future = shortsRelease(await shortsPublicConfig('deployment', mainnet));
      await loadShortsArtifact(future, mainnet);
      await shortsPublicConfig('publishingPolicy', mainnet);
      if (artifact.bytecodeHash !== release.bytecodeHash || deployment.scope.contract !== release.contract) process.exit(2);
      if (process.env.SHORTS_BUNDLE_AMBIENT) process.exit(3);
    })().catch(() => process.exit(1));`;
  await writeFile(join(dir, '.env'), 'SHORTS_BUNDLE_AMBIENT=must-not-load\n');
  execFileSync(process.execPath, ['-e', code], {cwd: dir, env: {PATH: process.env.PATH}, stdio: 'pipe', timeout: 15000});
});
