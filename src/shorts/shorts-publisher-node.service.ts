import { shortsJsonValue } from './shorts-environment';
import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import {
  AccountMemory,
  AeSdk,
  Contract,
  Node,
  buildTx,
  unpackTx,
  Tag,
} from '@aeternity/aepp-sdk';
import { shortsContractPolicy, shortsVideo } from './shorts-contract-policy';
import { createHttpHeaders, HttpClient } from '@azure/core-rest-pipeline';
import { createHash } from 'node:crypto';
import {
  SHORTS_PUBLISHER_CONFIG,
  ShortsPublisherConfig,
} from './shorts-publisher.config';
import {
  PublicationIntent,
  publicationCalldata,
} from './shorts-publication-transaction';
import { SignedPublicationClaim } from './shorts-publication-boundary.service';
import {
  observePublication,
  publicationGeneration,
  publicationHead,
} from './shorts-publication-observation';
import { receiptHash } from './shorts-receipts.service';
import { currentPublisherAttempt } from './shorts-publisher-attempt';
import {
  assertActiveShortsContract,
  assertShortsReleaseConfig,
} from './shorts-release';

/** No redirects, implicit retries, unbounded response bodies or ambient credentials. */
export function publisherTransport(
  origin: string,
  timeoutMs = 8000,
): HttpClient {
  return {
    async sendRequest(request) {
      const attempt = currentPublisherAttempt();
      const url = new URL(request.url);
      if (
        url.origin !== origin ||
        url.username ||
        url.password ||
        !url.pathname.startsWith('/v3/') ||
        !['GET', 'POST'].includes(request.method) ||
        (request.method === 'POST' &&
          !['/v3/dry-run', '/v3/transactions'].includes(url.pathname))
      )
        throw new Error('Publisher node request outside its authority');
      if (
        request.body != null &&
        (typeof request.body !== 'string' || request.body.length > 131072)
      )
        throw new Error('Publisher request is too large');
      const controller = new AbortController();
      const abort = () => controller.abort();
      const timer = setTimeout(abort, timeoutMs);
      request.abortSignal?.addEventListener('abort', abort);
      attempt?.signal.addEventListener('abort', abort, { once: true });
      if (request.abortSignal?.aborted) abort();
      try {
        attempt?.check();
        controller.signal.throwIfAborted();
        const response = await fetch(url, {
          method: request.method,
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: request.body as string | undefined,
          signal: controller.signal,
          redirect: 'error',
        });
        if (Number(response.headers.get('content-length') || 0) > 5242880)
          throw new Error('Publisher response is too large');
        const parts: Buffer[] = [];
        let length = 0;
        if (response.body)
          for await (const value of response.body as any) {
            length += value.byteLength;
            if (length > 5242880)
              throw new Error('Publisher response is too large');
            parts.push(Buffer.from(value));
          }
        attempt?.check();
        controller.signal.throwIfAborted();
        return {
          request,
          status: response.status,
          headers: createHttpHeaders(Object.fromEntries(response.headers)),
          bodyAsText: Buffer.concat(parts).toString('utf8'),
        };
      } finally {
        clearTimeout(timer);
        request.abortSignal?.removeEventListener('abort', abort);
        attempt?.signal.removeEventListener('abort', abort);
        controller.abort();
      }
    },
  };
}

@Injectable()
export class ShortsPublisherNodeService implements OnModuleInit {
  private account: AccountMemory;
  private node: Node;
  private contract: Contract<any>;
  constructor(
    @Inject(SHORTS_PUBLISHER_CONFIG)
    private readonly config: ShortsPublisherConfig,
  ) {}
  async onModuleInit() {
    await this.initializeClient();
    await this.verify();
  }
  protected async initializeClient() {
    const key = shortsJsonValue(
      this.config.keyJson,
      'SHORTS_OPERATOR_KEY_JSON',
      4096,
    );
    try {
      this.account = new AccountMemory(key.secretKey);
    } catch {
      throw new Error('Invalid publisher signing key');
    }
    if (this.account.address !== this.config.operator)
      throw new Error('Publisher key identity mismatch');
    this.node = new Node(this.config.nodeUrl, {
      retryCount: 0,
      httpClient: publisherTransport(this.config.nodeUrl),
    });
    const sdk = new AeSdk({
      nodes: [{ name: 'publisher', instance: this.node }],
    });
    this.contract = await Contract.initialize({
      ...sdk.getContext(),
      aci: this.config.artifact.aci,
      address: this.config.scope.contract as `ct_${string}`,
    });
  }
  private async verifyIdentity() {
    if ((await this.node.getStatus()).networkId !== this.config.release.network)
      throw new Error('Publisher network changed');
    const code = await this.node.getContractCode(this.config.scope.contract);
    if (
      createHash('sha256').update(code.bytecode).digest('hex') !==
      this.config.artifact.bytecodeHash
    )
      throw new Error('Publisher contract bytecode changed');
    const { decodedResult: cfg } = await this.contract.$call('get_config', [], {
      callStatic: true,
    });
    assertShortsReleaseConfig(this.config.release, cfg);
    const policy = shortsContractPolicy(
      cfg,
      this.config.release.schemaVersion,
      this.config.release.aciHash,
    );
    if (policy.operator !== this.config.operator)
      throw new Error('Publisher is no longer authorized by the contract');
    const { decodedResult: status } = await this.contract.$call(
      'migration_status',
      [],
      { callStatic: true },
    );
    assertActiveShortsContract(status, this.config.release);
    return policy;
  }
  async verify() {
    const policy = await this.verifyIdentity();
    if (!policy.publishingEnabled)
      throw new Error('Publisher is no longer authorized by the contract');
  }
  /** Read-only preflight. Does not prepare, sign or submit a transaction. */
  async readiness() {
    const policy = await this.verifyIdentity();
    let balance: bigint;
    try {
      balance = BigInt(
        (await this.node.getAccountByPubkey(this.config.operator)).balance,
      );
    } catch (error) {
      if (
        !error ||
        typeof error !== 'object' ||
        !('statusCode' in error) ||
        error.statusCode !== 404
      )
        throw error;
      balance = 0n;
    }
    return {
      network: this.config.scope.network,
      contract: this.config.scope.contract,
      operator: this.config.operator,
      contractPublishingEnabled: policy.publishingEnabled,
      balanceAettos: balance.toString(),
      // A concrete publication checks its calculated fee and gas against this balance.
      funded: balance > 0n,
    };
  }
  private head() {
    return publicationHead(this.node, this.config.release.network);
  }
  private matches(intent: PublicationIntent, value: any) {
    return (
      !!value &&
      !value.withdrawn &&
      value.creator === intent.creator &&
      value.cid === intent.cid &&
      BigInt(value.size) === BigInt(intent.bytes)
    );
  }
  private generation(height: number) {
    return publicationGeneration(this.node, height);
  }
  async existing(intent: PublicationIntent) {
    const tip = await this.head(),
      height = tip.height - this.config.policy.confirmations;
    if (height < 0) throw new Error('Chain has insufficient confirmations');
    const generation = await this.generation(height);
    const value = await shortsVideo(
      this.contract,
      intent.id,
      this.config.release.schemaVersion,
      { top: generation.keyBlock.hash as `kh_${string}` },
    );
    if (
      (await this.generation(height)).keyBlock.hash !== generation.keyBlock.hash
    )
      throw new Error('Publication observation changed during recovery');
    if (!value) {
      const latest = await shortsVideo(
        this.contract,
        intent.id,
        this.config.release.schemaVersion,
      );
      if (latest) throw new Error('Existing publication awaits confirmation');
      return undefined;
    }
    if (!this.matches(intent, value))
      throw new Error(
        'Existing publication conflicts with its immutable intent',
      );
    return {
      blockHash: generation.keyBlock.hash,
      height,
      tipHeight: tip.height,
    };
  }
  async prepare(intent: PublicationIntent) {
    await this.verify();
    const head = await this.head(),
      account = await this.node.getAccountByPubkey(this.config.operator);
    if (
      account.kind !== 'basic' ||
      !Number.isSafeInteger(account.nonce) ||
      account.nonce < 0 ||
      BigInt(account.balance) <= 0n
    )
      throw new Error('Publisher account is unavailable or underfunded');
    // The SDK reads nonce from these options, although its public declaration omits it.
    const options = {
      callStatic: true,
      onAccount: this.account,
      nonce: account.nonce + 1,
      amount: 0,
      absoluteTtl: true,
      ttl: head.height + Math.min(30, this.config.policy.maxTtlBlocks),
      gasLimit: 1000000,
    };
    const simulation = await this.contract.$call(
      'publish',
      [intent.id, intent.creator, intent.cid, intent.bytes],
      options,
    );
    currentPublisherAttempt();
    const gasUsed = Number(simulation.result?.gasUsed);
    if (!Number.isSafeInteger(gasUsed) || gasUsed < 1)
      throw new Error('Publication simulation did not report gas usage');
    if (Math.ceil(gasUsed * 1.2) + 1000 > 1000000)
      throw new Error('Publication simulation exceeds its gas budget');
    const unsigned = buildTx({
      ...unpackTx(simulation.rawTx, Tag.ContractCallTx),
      gasLimit: Math.ceil(gasUsed * 1.2) + 1000,
      fee: undefined,
    });
    const bounded = unpackTx(unsigned, Tag.ContractCallTx) as any;
    if (
      bounded.callerId !== this.config.operator ||
      bounded.contractId !== this.config.scope.contract ||
      bounded.callData !== publicationCalldata(intent) ||
      BigInt(bounded.amount) !== 0n ||
      bounded.nonce !== account.nonce + 1 ||
      bounded.ttl !== options.ttl ||
      bounded.abiVersion !== 3
    )
      throw new Error('Publication simulation changed the signing intent');
    if (
      BigInt(bounded.fee) +
        BigInt(bounded.gasLimit) * BigInt(bounded.gasPrice) >
      BigInt(account.balance)
    )
      throw new Error(
        'Publisher balance is below the calculated transaction cost',
      );
    return {
      rawTransaction: await this.account.signTransaction(unsigned, {
        networkId: this.config.release.network,
      }),
      accountNonce: account.nonce,
      height: head.height,
    };
  }
  observe(claim: SignedPublicationClaim) {
    return observePublication(
      this.node,
      {
        network: this.config.release.network,
        contract: this.config.scope.contract,
        operator: this.config.operator,
        transactionHash: claim.transactionHash,
        intent: claim.intent,
        nonce: claim.nonce,
      },
      this.config.policy.confirmations,
    );
  }
  async canBroadcast(claim: SignedPublicationClaim) {
    const head = await this.head(),
      account = await this.node.getAccountByPubkey(this.config.operator);
    return (
      account.kind === 'basic' &&
      account.nonce === claim.nonce - 1 &&
      head.height < claim.ttl
    );
  }
  async expiry(claim: SignedPublicationClaim) {
    // TTL is inclusive. When the nonce remains unused, a recent finalized
    // snapshot suffices even if the node has pruned state at TTL + 1. If
    // another call used the nonce later, inspect the first block after TTL.
    const tip = await this.head();
    const matureHeight = tip.height - this.config.policy.confirmations;
    if (matureHeight <= claim.ttl) return;
    const current = await this.node.getAccountByPubkey(this.config.operator);
    if (
      current.id !== this.config.operator ||
      current.kind !== 'basic' ||
      !Number.isSafeInteger(current.nonce) ||
      current.nonce < claim.nonce - 1
    )
      return;
    const height = current.nonce < claim.nonce ? matureHeight : claim.ttl + 1;
    const anchor = await this.node.getKeyBlockByHeight(height);
    if (anchor.height !== height) throw new Error('Invalid expiry anchor');
    receiptHash(anchor.hash, 'kh_');
    const account = await this.node.getAccountByPubkeyAndHash(
      this.config.operator,
      anchor.hash,
    );
    if (
      account.id !== this.config.operator ||
      account.kind !== 'basic' ||
      account.nonce !== claim.nonce - 1
    )
      return;
    if ((await this.observe(claim)).state !== 'absent') return;
    const after = await this.head();
    const canonical = await this.node.getKeyBlockByHeight(height);
    if (
      after.height - height < this.config.policy.confirmations ||
      canonical.height !== height ||
      canonical.hash !== anchor.hash
    )
      return;
    return {
      blockHash: anchor.hash,
      height,
      tipHeight: after.height,
      accountNonce: account.nonce,
    };
  }
  async broadcast(rawTransaction: string, transactionHash: string) {
    const result = await this.node.postTransaction({ tx: rawTransaction });
    if (result.txHash !== transactionHash)
      throw new Error('Publication submission hash mismatch');
  }
}
