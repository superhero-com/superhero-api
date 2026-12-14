import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Encoding, isAddressValid } from '@aeternity/aepp-sdk';
import { parseShortTip } from '../tipping/utils/short-tip.util';
import { ShortsChainService } from './shorts-chain.service';
import { ShortsDatabaseService } from './shorts-database.service';
import { ShortsIndexNetworkService } from './shorts-index-network.service';
import { shortsRuntimeScope } from './shorts-runtime-scope';

/** Shorts identity checks and reads; spends are persisted by the shared tipping plugin. */
@Injectable()
export class ShortsTipsService {
  constructor(
    private readonly chain: ShortsChainService,
    private readonly db: ShortsDatabaseService,
    private readonly network: ShortsIndexNetworkService,
  ) {}

  async accepts(payload: string, recipient: string): Promise<boolean> {
    const target = parseShortTip(payload);
    const scope = shortsRuntimeScope(this.chain);
    if (
      !target ||
      target.network !== scope.network ||
      (target.contract !== scope.contract &&
        target.contract !== this.chain.release.previousContract)
    )
      return false;
    await this.network.ensure();
    // Creator identity survives withdrawal. A legitimate earlier tip remains
    // attributable during backfill; current playback eligibility is separate.
    const video = await this.chain.read('get_short', [target.id]);
    shortsRuntimeScope(this.chain);
    return !!video && video.creator === recipient;
  }

  async summary(id: string, creator: string, pending = '') {
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(id)) throw new NotFoundException();
    if (typeof pending !== 'string' || pending.length > 1600)
      throw new BadRequestException('Invalid pending tip hashes');
    const hashes = pending ? pending.split(',') : [];
    if (
      hashes.length > 20 ||
      hashes.some((hash) => !isAddressValid(hash, Encoding.TxHash))
    ) {
      throw new BadRequestException('Invalid pending tip hashes');
    }
    const scope = shortsRuntimeScope(this.chain);
    const payload = `TIP_SHORT:${scope.network}:${scope.contract}:${id}`;
    if (!(await this.accepts(payload, creator)))
      throw new NotFoundException('Short creator not found');
    // One snapshot provides both the total and receipts already included in it,
    // so clients never add a mined receipt twice while indexing catches up.
    const [row] = await this.db.query(
      `SELECT COALESCE(SUM(t.amount::numeric),0)::text AS "totalTips", COUNT(*)::int AS count,
       COALESCE(array_agg(t.tx_hash) FILTER (WHERE t.tx_hash=ANY($3::varchar[])),ARRAY[]::varchar[]) AS "indexedHashes"
       FROM tips t JOIN txs tx ON tx.hash=t.indexed_tx_hash
       WHERE t.type=ANY($1::varchar[]) AND t.receiver_address=$2 AND t.sender_address<>t.receiver_address`,
      [
        this.chain.release.previousContract
          ? [
              payload,
              `TIP_SHORT:${scope.network}:${this.chain.release.previousContract}:${id}`,
            ]
          : [payload],
        creator,
        hashes,
      ],
    );
    shortsRuntimeScope(this.chain);
    return { ...scope, id, creator, ...row };
  }
}
