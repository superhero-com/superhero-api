import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Encoding, isAddressValid } from '@aeternity/aepp-sdk';
import { AeSdkService } from '@/ae/ae-sdk.service';
import { Tx, PluginBatchResult } from '../plugin.interface';
import { BasePluginSyncService } from '../base-plugin-sync.service';
import { TimelineLikesStore, LikeChange } from './timeline-likes.store';
import { validPostId } from './timeline-likes.config';
import aci from './TimelineLikes.aci.json';

// SHA-256 of the encoded bytecode string in artifacts/TimelineLikes.json.
const bytecodeSha256 =
  '07822034c033e1148d67f8eb5d90ff46592c14c7fc42a4f3e66064467e9b2498';

// Keep the outer transaction hash for reorgs. A forwarding contract can own
// likes, so membership is determined by the event actor, never the payer.
function contractCall(tx: Partial<Tx>) {
  let call = tx.raw;
  for (
    let depth = 0;
    depth < 3 && ['PayingForTx', 'GAMetaTx', 'GaMetaTx'].includes(call?.type);
    depth++
  ) {
    if (call.returnType && call.returnType !== 'ok') return undefined;
    call = call.tx?.tx ?? call.tx;
  }
  return (call?.type ?? tx.type) === 'ContractCallTx' ? call : undefined;
}

export function matchesLikes(tx: Partial<Tx>, contract: string): boolean {
  if (tx.contract_id === contract) return true;
  const call = contractCall(tx);
  return (
    call?.contractId === contract ||
    (Array.isArray(call?.log) &&
      call.log.some((entry) => entry?.address === contract))
  );
}

// A log query promises at least one event. An incomplete cached transaction
// must be refreshed before advancing coverage, even if its hash is known.
export function hasReceipt(tx: Tx): boolean {
  const call = contractCall(tx);
  return (
    call?.returnType === 'ok' && Array.isArray(call.log) && call.log.length > 0
  );
}

@Injectable()
export class TimelineLikesSync extends BasePluginSyncService {
  protected readonly logger = new Logger(TimelineLikesSync.name);
  private verified?: Promise<void>;

  constructor(
    ae: AeSdkService,
    private readonly store: TimelineLikesStore,
  ) {
    super(ae);
  }

  async verifyDeployment() {
    const deployment = this.store.deployment;
    if (!deployment) return;
    this.verified ??= (async () => {
      const node = this.aeSdkService.sdk.api;
      const status = await node.getStatus();
      if (status.networkId !== deployment.network)
        throw new Error('Timeline node network mismatch');
      const { bytecode } = await node.getContractCode(deployment.contract);
      if (
        createHash('sha256').update(bytecode).digest('hex') !== bytecodeSha256
      )
        throw new Error('Unrecognized timeline likes bytecode');
    })().catch((error) => {
      this.verified = undefined;
      throw error;
    });
    await this.verified;
  }

  private changes(
    tx: Tx,
    decoder: Awaited<ReturnType<BasePluginSyncService['getContract']>>,
  ): LikeChange[] {
    const { contract, height } = this.store.deployment!;
    if (
      !Number.isSafeInteger(tx.block_height) ||
      tx.block_height < height ||
      !tx.hash ||
      !tx.block_hash
    ) {
      throw new Error('Unmined or out of range timeline transaction');
    }
    const call = contractCall(tx);
    if (call?.returnType === 'error' || call?.returnType === 'revert')
      return [];
    if (call?.returnType !== 'ok' || !Array.isArray(call.log))
      throw new Error('Missing timeline execution evidence');
    const events: LikeChange[] = [];
    for (const [index, log] of call.log.entries()) {
      if (log?.address !== contract) continue;
      const [event] = decoder.$decodeEvents(this.normalizeEventTopics([log]));
      if (event.name !== 'PostLiked' && event.name !== 'PostUnliked') continue;
      const [actor, total, id] = event.args;
      if (
        log.topics.length !== 3 ||
        typeof total !== 'bigint' ||
        total < 0n ||
        (event.name === 'PostLiked' && total === 0n) ||
        !validPostId(id) ||
        typeof actor !== 'string' ||
        !isAddressValid(actor, Encoding.AccountAddress) ||
        ((call.contractId ?? tx.contract_id) === contract &&
          actor !== (call.callerId ?? tx.caller_id))
      ) {
        throw new Error('Invalid timeline like event');
      }
      events.push({
        tx_hash: tx.hash,
        event_index: index,
        post_id: id,
        wallet: actor,
        delta: event.name === 'PostLiked' ? 1 : -1,
      });
    }
    return events;
  }

  async processBatch(txs: Tx[]): Promise<PluginBatchResult> {
    const failed: PluginBatchResult['failed'] = [];
    const deployment = this.store.deployment;
    if (!deployment || !txs.length) return { failed };
    await this.verifyDeployment();
    const decoder = await this.getContract(deployment.contract, aci);
    const events: LikeChange[] = [];
    for (const tx of txs) {
      try {
        events.push(...this.changes(tx, decoder));
      } catch (error) {
        failed.push({ tx, error: error as Error });
      }
    }
    await this.store.apply(events);
    return { failed };
  }

  async processTransaction(tx: Tx) {
    const { failed } = await this.processBatch([tx]);
    if (failed.length) throw failed[0].error;
  }
}
