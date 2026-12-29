import { Inject, Injectable } from '@nestjs/common';
import { AciContractCallEncoder } from '@aeternity/aepp-calldata';
import {
  buildTxAsync,
  buildTxHash,
  DRY_RUN_ACCOUNT,
  Encoded,
  MemoryAccount,
  Node,
  Tag,
  unpackTx,
  buildTx,
} from '@aeternity/aepp-sdk';
import { ProfileSpendQueueService } from '../profile/services/profile-spend-queue.service';
import { publisherTransport } from '../shorts/shorts-publisher-node.service';
import { postDigest } from '../social/utils/post-digest.util';
import { fetchJson } from '../utils/common';
import {
  PUBLISH_TTL_BLOCKS,
  SCHEDULED_POSTS_CONFIG,
  ScheduledPostsConfig,
} from './scheduled-posts.config';
import { decodePayload, paidPostId, Payment } from './scheduled-posts-payment';

const FUNCTION = 'post_without_tip_sig';
const ABI_VERSION = 3;
const DRY_RUN_GAS = 1_500_000;
const PAGE = 100;
const MAX_PAGES = 200;

// Only the entrypoint used here.
const ACI = [
  {
    contract: {
      name: 'Tipping',
      kind: 'contract_main',
      payable: true,
      typedefs: [],
      functions: [
        {
          name: FUNCTION,
          arguments: [
            { name: 'title', type: 'string' },
            { name: 'media', type: { list: ['string'] } },
            { name: 'author', type: 'address' },
            { name: 'sig', type: 'signature' },
          ],
          payable: false,
          returns: 'int',
          stateful: true,
        },
      ],
    },
  },
];

export interface SignedPost {
  title: string;
  media: string[];
  author: string;
  signature: Uint8Array;
}
export interface Cost {
  cost: bigint;
  gasPrice: bigint;
}
export interface PreparedPost extends Cost {
  tx: string;
  hash: string;
  ttl: number;
  /** The balance the chain asks for; what is not used stays in the account. */
  reserve: bigint;
}
export type Found =
  | { state: 'missing' | 'pending' }
  | { state: 'mined'; height: number; payment: Payment };
export interface Receipt {
  ok: boolean;
  cost: bigint;
}

/** The contract refused the post, so sending it can only cost money. */
export class PostRefusedError extends Error {}

/** Everything scheduled posts read from the chain and send to it. */
@Injectable()
export class ScheduledPostsChain {
  private readonly node: Node;
  private readonly encoder = new AciContractCallEncoder(ACI);

  constructor(
    @Inject(SCHEDULED_POSTS_CONFIG)
    private readonly config: ScheduledPostsConfig,
    private readonly wallets: ProfileSpendQueueService,
  ) {
    this.node = new Node(config.node, {
      retryCount: 0,
      httpClient: publisherTransport(config.node),
    });
  }

  private get account(): MemoryAccount {
    return this.wallets.getRewardAccount(
      this.config.privateKey,
      'SCHEDULED_POSTS_PRIVATE_KEY',
    );
  }

  get address(): string {
    return this.account.address;
  }

  async height(): Promise<number> {
    return (await this.node.getCurrentKeyBlockHeight()).height;
  }

  /** Balance and last used nonce; an account that never got anything has none. */
  async state(address = this.address) {
    try {
      const { balance, nonce } = await this.node.getAccountByPubkey(address);
      return { balance: BigInt(balance), nonce: Number(nonce) };
    } catch (error) {
      if (statusOf(error) === 404) return { balance: 0n, nonce: 0 };
      throw error;
    }
  }

  /** Counts this account's transactions that still wait in the pool. */
  async nextNonce(): Promise<number> {
    return (await this.node.getAccountNextNonce(this.address)).nextNonce;
  }

  private callData({ title, media, author, signature }: SignedPost) {
    return this.encoder.encodeCall('Tipping', FUNCTION, [
      title,
      media,
      author,
      signature,
    ]) as Encoded.ContractBytearray;
  }

  /** Gas the call really uses, from a simulation that changes nothing. */
  private async gas(callData: Encoded.ContractBytearray): Promise<number> {
    const callerId = DRY_RUN_ACCOUNT.pub;
    const { nextNonce } = await this.node.getAccountNextNonce(callerId);
    const tx = buildTx({
      tag: Tag.ContractCallTx,
      callerId,
      contractId: this.config.contract as Encoded.ContractAddress,
      amount: 0,
      gasLimit: DRY_RUN_GAS,
      gasPrice: 1e9,
      nonce: nextNonce,
      abiVersion: ABI_VERSION,
      callData,
    });
    const { results } = await this.node.protectedDryRunTxs({ txs: [{ tx }] });
    const call = results[0]?.callObj;
    if (!call) throw new Error('Simulation gave no result');
    if (call.returnType !== 'ok') throw new PostRefusedError();
    return Number(call.gasUsed);
  }

  private async build(
    callData: Encoded.ContractBytearray,
    callerId: Encoded.AccountAddress,
    nonce: number,
    ttl: number,
  ) {
    const gasUsed = await this.gas(callData);
    // The SDK picks the gas price and the fee, as it does for wallets.
    const tx = await buildTxAsync({
      tag: Tag.ContractCallTx,
      callerId,
      contractId: this.config.contract as Encoded.ContractAddress,
      amount: 0,
      gasLimit: Math.ceil(gasUsed * 1.2) + 1000,
      nonce,
      ttl,
      absoluteTtl: true,
      abiVersion: ABI_VERSION,
      callData,
      onNode: this.node,
    });
    const built = unpackTx(tx, Tag.ContractCallTx) as any;
    const gasPrice = BigInt(built.gasPrice);
    return {
      tx,
      gasPrice,
      cost: BigInt(built.fee) + BigInt(gasUsed) * gasPrice,
      reserve: BigInt(built.fee) + BigInt(built.gasLimit) * gasPrice,
    };
  }

  /** What publishing this text costs right now, before its author signed it. */
  async estimate(title: string, media: string[]): Promise<Cost> {
    // Any author costs the same, so one that exists only here signs it.
    const author = MemoryAccount.generate();
    const signature = await author.signMessage(
      postDigest(title, media) as unknown as string,
    );
    const { cost, gasPrice } = await this.build(
      this.callData({ title, media, author: author.address, signature }),
      author.address,
      1,
      (await this.height()) + PUBLISH_TTL_BLOCKS,
    );
    return { cost, gasPrice };
  }

  /** Signs the transaction that publishes a post. Does not send it. */
  async prepare(post: SignedPost, nonce: number): Promise<PreparedPost> {
    const ttl = (await this.height()) + PUBLISH_TTL_BLOCKS;
    const { tx, ...costs } = await this.build(
      this.callData(post),
      this.account.address,
      nonce,
      ttl,
    );
    const signed = await this.account.signTransaction(tx, {
      networkId: this.config.network,
    });
    return { ...costs, tx: signed, hash: buildTxHash(signed), ttl };
  }

  /** The chain takes a signed transaction once, so this is safe to repeat. */
  async broadcast(tx: string): Promise<void> {
    await this.node.postTransaction({ tx });
  }

  async find(hash: string): Promise<Found> {
    try {
      const { blockHeight, tx } = (await this.node.getTransactionByHash(
        hash,
      )) as any;
      if (!(blockHeight >= 0)) return { state: 'pending' };
      return {
        state: 'mined',
        height: blockHeight,
        payment: {
          type: tx.type,
          sender: tx.senderId ?? tx.callerId ?? tx.gaId ?? '',
          recipient: tx.recipientId ?? '',
          amount: BigInt(tx.amount ?? 0),
          payload: decodePayload(tx.payload),
        },
      };
    } catch (error) {
      // 410: the node dropped it from its pool.
      if ([404, 410].includes(statusOf(error))) return { state: 'missing' };
      throw error;
    }
  }

  /** The result of a mined post and what it cost. */
  async receipt(hash: string): Promise<Receipt | undefined> {
    const [{ callInfo }, { tx }] = (await Promise.all([
      this.node.getTransactionInfoByHash(hash),
      this.node.getTransactionByHash(hash),
    ])) as any[];
    if (!callInfo) return undefined;
    return {
      ok: callInfo.returnType === 'ok',
      cost:
        BigInt(tx.fee) + BigInt(callInfo.gasUsed) * BigInt(callInfo.gasPrice),
    };
  }

  /**
   * Hashes of payments that name a scheduled post, newest first, until `known`
   * says a whole page was seen before. They only tell where to look: the node
   * decides what a payment is worth.
   */
  async paymentHashes(
    known: (hashes: string[]) => Promise<Set<string>>,
  ): Promise<{ hashes: string[]; complete: boolean }> {
    const hashes: string[] = [];
    let path = `/v3/transactions?spend.recipient_id=${this.address}&limit=${PAGE}`;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const { data, next } = await fetchJson(
        `${this.config.middleware}${path}`,
      );
      const named = (data ?? [])
        .filter(({ tx }) => paidPostId(decodePayload(tx?.payload)))
        .map(({ hash }) => hash as string);
      const seen = await known(named);
      hashes.push(...named.filter((hash) => !seen.has(hash)));
      if (!next || (named.length > 0 && seen.size === named.length))
        return { hashes, complete: true };
      path = String(next).replace(/^\/mdw/, '');
    }
    return { hashes, complete: false };
  }
}

export const statusOf = (error: unknown): number | undefined =>
  (error as { statusCode?: number } | undefined)?.statusCode;

/** Errors of the SDK can repeat a transaction, and with it a signature. */
export const safeReason = (error: unknown): string => {
  const name = error instanceof Error ? error.name : 'Error';
  const status = statusOf(error);
  return status ? `${name} ${status}` : name;
};
