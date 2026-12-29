import {
  buildTx,
  buildTxHash,
  decode,
  Encoded,
  hash,
  Tag,
  unpackTx,
  verifySignature,
} from '@aeternity/aepp-sdk';
import { PAYMENT_PAYLOAD_PREFIX } from './scheduled-posts.config';

/** A payment as the chain or a signed transaction states it. */
export interface Payment {
  type: string;
  sender: string;
  recipient: string;
  amount: bigint;
  payload: string;
}

export interface SignedPayment extends Payment {
  hash: string;
  fee: bigint;
  ttl: number;
}

export type PaymentProblem =
  | 'not_a_payment'
  | 'wrong_recipient'
  | 'wrong_post'
  | 'wrong_sender'
  | 'too_small'
  /** No post has this id, or its unpaid quote was already removed. */
  | 'no_post'
  /** The post has another payment. */
  | 'extra'
  | 'no_signature';

export const paymentPayload = (id: string) => `${PAYMENT_PAYLOAD_PREFIX}${id}`;

export function decodePayload(payload: unknown): string {
  try {
    return typeof payload === 'string' && payload
      ? Buffer.from(decode(payload as Encoded.Bytearray)).toString('utf8')
      : '';
  } catch {
    return '';
  }
}

/** The scheduled post a payment names, if any. */
export function paidPostId(payload: string): string | undefined {
  if (!payload.startsWith(PAYMENT_PAYLOAD_PREFIX)) return undefined;
  const id = payload.slice(PAYMENT_PAYLOAD_PREFIX.length);
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
    ? id
    : undefined;
}

/** Why a payment does not pay for this post; undefined when it does. */
export function paymentProblem(
  payment: Payment,
  post: { id: string; author: string; amount: string | bigint },
  account: string,
): PaymentProblem | undefined {
  if (payment.type !== 'SpendTx') return 'not_a_payment';
  if (payment.recipient !== account) return 'wrong_recipient';
  if (paidPostId(payment.payload) !== post.id) return 'wrong_post';
  if (payment.sender !== post.author) return 'wrong_sender';
  if (payment.amount < BigInt(post.amount)) return 'too_small';
  return undefined;
}

/** Reads a signed payment, or undefined when its sender did not sign it. */
export function parseSignedPayment(
  tx: string,
  network: string,
): SignedPayment | undefined {
  try {
    const signed = unpackTx(tx as Encoded.Transaction, Tag.SignedTx) as any;
    const inner = signed.encodedTx;
    if (inner.tag !== Tag.SpendTx || signed.signatures.length !== 1)
      return undefined;
    const bytes = decode(buildTx(inner));
    const signature = signed.signatures[0];
    const id = Buffer.from(network);
    // Wallets sign the hash of a transaction; older ones the transaction.
    const valid = [hash(bytes), bytes].some((data) =>
      verifySignature(
        Buffer.concat([id, data]),
        signature,
        inner.senderId as Encoded.AccountAddress,
      ),
    );
    if (!valid) return undefined;
    return {
      type: 'SpendTx',
      hash: buildTxHash(tx as Encoded.Transaction),
      sender: inner.senderId,
      recipient: inner.recipientId,
      amount: BigInt(inner.amount),
      fee: BigInt(inner.fee),
      ttl: Number(inner.ttl),
      payload: decodePayload(inner.payload),
    };
  } catch {
    return undefined;
  }
}
