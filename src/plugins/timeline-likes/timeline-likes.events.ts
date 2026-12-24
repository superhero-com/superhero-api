import { AciContractCallEncoder } from '@aeternity/aepp-calldata';
import { encode, Encoding, isAddressValid } from '@aeternity/aepp-sdk';
import { Tx } from '../plugin.interface';
import { validPostId } from './timeline-likes.config';
import aci from './TimelineLikes.aci.json';

export interface LikeEvent {
  event_index: number;
  post_id: string;
  wallet: string;
  delta: 1 | -1;
}

/** One row of the middleware's `/v3/contracts/logs`. */
export interface LogRow {
  contract_id: string;
  call_tx_hash: string;
  block_hash: string;
  height: number;
  log_idx: number;
  event_hash: string;
  args: string[];
  data: string;
  ext_caller_contract_id: string | null;
}

const decoder = new AciContractCallEncoder(aci);

/** The contract call or creation inside any wrapping transactions. */
function unwrap(tx: Partial<Tx>) {
  let call = tx.raw;
  let generalized = false;
  while (call?.tx) {
    generalized ||= call.type === 'GAMetaTx';
    call = call.tx.tx ?? call.tx;
  }
  return { call, generalized };
}

export function matchesLikes(tx: Partial<Tx>, contract: string): boolean {
  const { call } = unwrap(tx);
  return (
    call?.contractId === contract ||
    (Array.isArray(call?.log) &&
      call.log.some((entry) => entry?.address === contract))
  );
}

export const isGeneralizedCall = (tx: Tx) => unwrap(tx).generalized;

export const hasLog = (tx: Tx) => unwrap(tx).call?.log?.length > 0;

function decodeLike(
  index: number,
  topics: Array<string | bigint>,
  data: string,
): LikeEvent[] {
  const [[name, args]] = Object.entries(
    decoder.decodeEvent(
      'TimelineLikes',
      data as `cb_${string}`,
      topics.map((topic) => BigInt(topic)),
    ),
  );
  if (name !== 'PostLiked' && name !== 'PostUnliked') return [];
  const [wallet, , post_id] = args;
  if (!validPostId(post_id) || !isAddressValid(wallet, Encoding.AccountAddress))
    throw new Error('Invalid timeline like event');
  const delta = name === 'PostLiked' ? 1 : -1;
  return [{ event_index: index, post_id, wallet, delta }];
}

export function receiptEvents(tx: Tx, contract: string): LikeEvent[] {
  const { call } = unwrap(tx);
  if (call?.returnType === 'error' || call?.returnType === 'revert') return [];
  if (call?.returnType !== 'ok' || !Array.isArray(call.log))
    throw new Error('Missing timeline execution evidence');
  const events = call.log.flatMap((entry, index) =>
    entry?.address === contract
      ? decodeLike(index, entry.topics, entry.data)
      : [],
  );
  // The event's actor owns the like, never the payer. A forwarding contract
  // can own likes too, so only a direct call has to match its caller.
  if (
    call.contractId === contract &&
    events.some((event) => event.wallet !== call.callerId)
  )
    throw new Error('Invalid timeline like event');
  return events;
}

export const rowEvents = (rows: LogRow[]): LikeEvent[] =>
  rows.flatMap((row) =>
    decodeLike(
      row.log_idx,
      [eventTopic(row.event_hash), ...row.args],
      encode(Buffer.from(row.data), Encoding.ContractBytearray),
    ),
  );

// Rows carry the first topic as base32hex: 256 bits padded to 52 digits.
const eventTopic = (hash: string) =>
  [...hash.replace(/=+$/, '')].reduce(
    (value, digit) => value * 32n + BigInt(parseInt(digit, 32)),
    0n,
  ) >> 4n;
