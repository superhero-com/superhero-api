require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { AccountMemory, encode, Encoding } = require('@aeternity/aepp-sdk');
const { publishingPolicy, publicationCalldata } = require('./shorts-publication-transaction');
const { observePublication } = require('./shorts-publication-observation');
const { shortsPublicConfig } = require('./shorts-public-config');

test('publication depth defaults to zero without environment configuration', async () => {
  for (const network of ['ae_mainnet', 'ae_uat']) {
    const bundled = await shortsPublicConfig('publishingPolicy', { AE_NETWORK_ID: network });
    assert.equal(bundled.confirmations, 0);
    const { confirmations, ...unspecified } = bundled;
    assert.equal(publishingPolicy(unspecified).confirmations, 0);
    for (const depth of [0, 1, 2, 3, 100])
      assert.equal(publishingPolicy({ ...bundled, confirmations: depth }).confirmations, depth);
    for (const depth of [-1, 101, 0.5, NaN, Infinity, null, '0', false])
      assert.throws(() => publishingPolicy({ ...bundled, confirmations: depth }), { status: 400 });
  }
});

for (const network of ['ae_mainnet', 'ae_uat']) {
  test(network + ': zero depth requires verified mining and preserves failure/reorg checks', async () => {
    const expected = {
      network, operator: AccountMemory.generate().address,
      contract: encode(randomBytes(32), Encoding.ContractAddress),
      transactionHash: encode(randomBytes(32), Encoding.TxHash), nonce: 1,
      intent: { id: randomUUID(), creator: AccountMemory.generate().address, cid: 'bafyfixture', bytes: 800 },
    };
    const blockHash = encode(randomBytes(32), Encoding.MicroBlockHash);
    const keyHash = encode(randomBytes(32), Encoding.KeyBlockHash);
    const changedHash = encode(randomBytes(32), Encoding.KeyBlockHash);
    let tip = 100, absent = false, reorg = false, generationReads = 0, included = true;
    const tx = { hash: expected.transactionHash, blockHeight: -1, blockHash,
      tx: { type: 'ContractCallTx', callerId: expected.operator, contractId: expected.contract,
        nonce: 1, amount: 0n, callData: publicationCalldata(expected.intent) } };
    const call = { callerId: expected.operator, contractId: expected.contract,
      callerNonce: 1, height: 100, returnType: 'ok' };
    const node = {
      getStatus: async () => ({ networkId: network }),
      getCurrentKeyBlock: async () => ({ height: tip, hash: keyHash }),
      getTransactionByHash: async () => {
        if (absent) throw Object.assign(new Error('absent'), { statusCode: 404 });
        return tx;
      },
      getGenerationByHeight: async height => ({ keyBlock: { height,
        hash: reorg && ++generationReads > 1 ? changedHash : keyHash }, microBlocks: [blockHash] }),
      getTransactionInfoByHash: async () => ({ callInfo: call }),
      getMicroBlockTransactionsByHash: async () => ({ transactions: included ? [{ hash: expected.transactionHash }] : [] }),
    };
    const observe = depth => observePublication(node, expected, depth);
    assert.equal((await observe(0)).state, 'pending', 'broadcast is not success');
    absent = true; assert.equal((await observe(0)).state, 'absent'); absent = false;
    tx.blockHeight = 100;
    const mined = await observe(0);
    assert.equal(mined.state, 'settled'); assert.equal(mined.proof.result, 'ok');
    assert.equal(mined.proof.tipHeight, mined.proof.height, 'no additional block required');
    for (const depth of [1, 2, 3]) {
      tip = 100 + depth - 1; assert.equal((await observe(depth)).state, 'pending');
      tip++; assert.equal((await observe(depth)).state, 'settled');
    }
    tip = 100;
    for (const result of ['revert', 'error']) {
      call.returnType = result;
      assert.equal((await observe(0)).proof.result, result, 'failed execution is never success');
    }
    call.returnType = 'unknown'; await assert.rejects(observe(0), /not canonical/); call.returnType = 'ok';
    included = false; await assert.rejects(observe(0), /not canonical/); included = true;
    call.callerNonce = 2; await assert.rejects(observe(0), /not canonical/); call.callerNonce = 1;
    reorg = true; generationReads = 0; await assert.rejects(observe(0), /confirmation changed/); reorg = false;
    tip = 99; assert.equal((await observe(0)).state, 'pending', 'a node behind the inclusion height cannot confirm');
    tip = 100; node.getStatus = async () => ({ networkId: 'wrong' });
    await assert.rejects(observe(0), /network changed/);
  });
}
