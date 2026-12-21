import {
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  TIMELINE_DEPLOYMENT,
  TimelineDeployment,
} from './timeline-likes.config';

export interface LikeChange {
  tx_hash: string;
  event_index: number;
  post_id: string;
  wallet: string;
  delta: 1 | -1;
}

// Each successful transition contributes exactly one signed unit. This works
// in either sync direction and for multiple changes in the same microblock.
// RETURNING limits the aggregate to newly inserted (or actually removed) logs.
const applyBalances = `
  INSERT INTO timeline_like_balances AS b (network, contract, post_id, wallet, balance)
  SELECT $1, $2, post_id, coalesce(wallet,''), sum(delta)
  FROM changed GROUP BY GROUPING SETS ((post_id), (post_id,wallet))
  HAVING sum(delta) <> 0
  ORDER BY post_id, coalesce(wallet,'')
  ON CONFLICT (network,contract,post_id,wallet)
  DO UPDATE SET balance = b.balance + excluded.balance`;

@Injectable()
export class TimelineLikesStore {
  constructor(
    private readonly db: DataSource,
    @Inject(TIMELINE_DEPLOYMENT) readonly deployment: TimelineDeployment | null,
  ) {}

  async apply(events: LikeChange[]) {
    if (!events.length || !this.deployment) return;
    const { network, contract } = this.deployment;
    await this.db.query(
      `WITH changed AS (
      INSERT INTO timeline_like_events (network,contract,tx_hash,event_index,post_id,wallet,delta)
      SELECT $1,$2,e.* FROM jsonb_to_recordset($3::jsonb)
        AS e(tx_hash text,event_index int,post_id text,wallet text,delta smallint)
      ORDER BY tx_hash,event_index
      ON CONFLICT DO NOTHING RETURNING post_id,wallet,delta
    ) ${applyBalances}`,
      [network, contract, JSON.stringify(events)],
    );
  }

  async remove(hashes: string[]) {
    if (!hashes.length || !this.deployment) return;
    const { network, contract } = this.deployment;
    await this.db.query(
      `WITH changed AS (
      DELETE FROM timeline_like_events WHERE network=$1 AND contract=$2
      AND tx_hash=ANY($3::text[]) RETURNING post_id,wallet,-delta AS delta
    ) ${applyBalances}`,
      [network, contract, hashes],
    );
  }

  async read(ids: string[], wallet?: string) {
    if (!this.deployment)
      throw new ServiceUnavailableException('Timeline likes disabled');
    const { network, contract } = this.deployment;
    const rows = await this.db.query(
      `SELECT p.id, coalesce(t.balance,0) AS total,
      coalesce(m.balance,0) AS member, scope.height
      FROM timeline_like_coverage scope CROSS JOIN unnest($3::text[]) WITH ORDINALITY AS p(id,ord)
      LEFT JOIN timeline_like_balances t ON t.network=$1 AND t.contract=$2 AND t.post_id=p.id AND t.wallet=''
      LEFT JOIN timeline_like_balances m ON m.network=$1 AND m.contract=$2 AND m.post_id=p.id AND m.wallet=$4
      WHERE scope.network=$1 AND scope.contract=$2 AND scope.ready
      ORDER BY p.ord`,
      [network, contract, ids, wallet ?? null],
    );
    if (!rows.length)
      throw new ServiceUnavailableException('Timeline likes are syncing');
    const posts = rows.map(({ id, total, member }) => {
      const count = Number(total);
      if (
        !Number.isSafeInteger(count) ||
        count < 0 ||
        !['0', '1'].includes(member) ||
        Number(member) > count
      ) {
        throw new ServiceUnavailableException('Timeline likes are reconciling');
      }
      return { id, count, liked: member === '1' };
    });
    return {
      network,
      contract,
      wallet: wallet ?? null,
      indexed_height: rows[0].height,
      posts,
    };
  }
}
