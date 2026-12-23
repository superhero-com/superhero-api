import {
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Tx } from '../plugin.interface';
import {
  TIMELINE_DEPLOYMENT,
  TimelineDeployment,
} from './timeline-likes.config';
import { TimelineLikesDto } from './timeline-likes.dto';
import { LikeEvent } from './timeline-likes.events';

type MinedTx = Pick<Tx, 'hash' | 'block_hash'>;

@Injectable()
export class TimelineLikesStore {
  constructor(
    private readonly db: DataSource,
    @Inject(TIMELINE_DEPLOYMENT) readonly deployment: TimelineDeployment | null,
  ) {}

  /** Even with no events: a re-mined transaction may have lost the ones it had. */
  replace(tx: MinedTx, events: LikeEvent[]): Promise<boolean> {
    return this.write(tx, events, true);
  }

  /** For a transaction whose events arrive in parts. */
  add(tx: MinedTx, events: LikeEvent[]): Promise<boolean> {
    return this.write(tx, events, false);
  }

  /**
   * Resolves false when `tx` was rolled back or re-mined since it was read. The
   * row lock holds off both until these events are committed.
   */
  private write(
    tx: MinedTx,
    events: LikeEvent[],
    replace: boolean,
  ): Promise<boolean> {
    const { contract } = this.deployment!;
    return this.db.transaction(async (manager) => {
      const current = await manager.query(
        'SELECT 1 FROM txs WHERE hash = $1 AND block_hash = $2 FOR UPDATE',
        [tx.hash, tx.block_hash],
      );
      if (!current.length) return false;
      if (replace) {
        await manager.query(
          'DELETE FROM timeline_like_events WHERE tx_hash = $1 AND contract = $2',
          [tx.hash, contract],
        );
      }
      if (events.length) {
        await manager.query(
          `INSERT INTO timeline_like_events
            (tx_hash, contract, event_index, post_id, wallet, delta)
          SELECT $1, $2, e.* FROM jsonb_to_recordset($3::jsonb)
            AS e(event_index int, post_id text, wallet text, delta smallint)
          ON CONFLICT DO NOTHING`,
          [tx.hash, contract, JSON.stringify(events)],
        );
      }
      return true;
    });
  }

  async read(ids: string[], wallet?: string): Promise<TimelineLikesDto> {
    if (!this.deployment)
      throw new ServiceUnavailableException('Timeline likes disabled');
    const { network, contract, height } = this.deployment;
    // A like can be missing while its unlike is indexed. Counting wallets keeps
    // that unlike from cancelling someone else's like, as a plain sum would.
    const rows = await this.db.query(
      `SELECT s.height, p.id, count(w.wallet)::int AS count,
        coalesce(bool_or(w.wallet = $3), false) AS liked
      FROM timeline_like_coverage s
      CROSS JOIN unnest($2::text[]) WITH ORDINALITY AS p(id, ord)
      LEFT JOIN (
        SELECT post_id, wallet FROM timeline_like_events
        WHERE contract = $1 AND post_id = ANY($2::text[])
        GROUP BY post_id, wallet HAVING sum(delta) > 0
      ) w ON w.post_id = p.id
      WHERE s.contract = $1 AND s.height >= $4
      GROUP BY s.height, p.id, p.ord ORDER BY p.ord`,
      [contract, ids, wallet ?? null, height],
    );
    if (!rows.length)
      throw new ServiceUnavailableException('Timeline likes are syncing');
    return {
      network,
      contract,
      wallet: wallet ?? null,
      indexed_height: rows[0].height,
      posts: rows.map(({ id, count, liked }) => ({ id, count, liked })),
    };
  }
}
