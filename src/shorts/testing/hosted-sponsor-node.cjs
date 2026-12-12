// Synthetic node transport for the API-owned worker. Real keys, SDK envelopes,
// shared wallet coordination and SQL persistence remain active; no chain is contacted.
const { AccountMemory, buildTxHash } = require('@aeternity/aepp-sdk');
const { AciContractCallEncoder } = require('@aeternity/aepp-calldata');
const { signedEnvelope } = require('./sponsor-process.cjs');
exports.hostedSponsorNode = (worker, input) => {
  const config = worker.config, network = config.release.network;
  const payer = new AccountMemory(config.secretKey);
  const codec = new AciContractCallEncoder(config.artifact.aci);
  const result = { signatures: 0, broadcasts: 0 };
  worker.account = { signTransaction: async (raw, options) => { result.signatures++; return payer.signTransaction(raw, options); } };
  worker.verify = async () => ({ likesEnabled: true, version: '3' });
  worker.contract = { _calldata: { encode: (...args) => codec.encodeCall(...args) },
    $call: async () => ({ decodedResult: { importing: false, frozen: false, abandoned: false } }) };
  const body = input.observedOuter && { hash: buildTxHash(input.observedOuter), ...signedEnvelope(input.observedOuter), blockHeight: input.minedHeight, blockHash: input.microHash };
  worker.node = {
    getStatus: async () => ({ networkId: network }),
    getTopHeader: async () => ({ height: input.headHeight, hash: input.microHash }),
    getCurrentKeyBlock: async () => ({ height: input.headHeight, hash: input.keyHash }),
    getAccountByPubkeyAndHash: async () => ({ kind: 'basic', nonce: 0 }),
    getAccountByPubkey: async () => ({ kind: 'basic', nonce: body ? 1 : 0, balance: 1000000000000000000n }),
    getAccountNextNonce: async () => ({ nextNonce: body ? 2 : 1 }),
    getRecentGasPrices: async () => [{ minGasPrice: 1000000000n, utilization: 0 }],
    protectedDryRunTxs: async () => ({ results: [{ result: 'ok', callObj: { returnType: 'ok', callerId: input.actor, callerNonce: 1, contractId: config.release.contract } }] }),
    getTransactionByHash: async hash => { if (!body || body.hash !== hash) throw { statusCode: 404 }; return body; },
    getGenerationByHeight: async () => ({ keyBlock: { hash: input.keyHash, height: input.minedHeight }, microBlocks: [input.microHash] }),
    getTransactionInfoByHash: async () => ({ callInfo: { callerId: input.actor, callerNonce: 1, contractId: config.release.contract, height: input.minedHeight, returnType: 'ok' } }),
    postTransaction: async ({tx}) => { result.broadcasts++; result.broadcastHash = buildTxHash(tx); return { txHash: result.broadcastHash }; },
  };
  worker.quoteCache = undefined;
  return result;
};
