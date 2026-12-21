import { Injectable } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import camelcaseKeysDeep from 'camelcase-keys-deep';
import { ACTIVE_NETWORK } from '@/configs/network';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { toMdwTx } from '@/mdw-sync/utils/to-mdw-tx';
import { fetchJson, resolveMiddlewareNextUrl } from '@/utils/common';
import { ITransaction } from '@/utils/types';
import { TimelineLikesStore } from './timeline-likes.store';
import {
  hasReceipt,
  matchesLikes,
  TimelineLikesSync,
} from './timeline-likes-sync.service';

// The global historical scan may already have passed this deployment when the
// plugin is enabled. Close gaps in the shared catch-up loop, one page per tick.
@Injectable()
export class TimelineLikesBackfill {
  private covered = -1;

  constructor(
    private readonly db: DataSource,
    private readonly store: TimelineLikesStore,
    private readonly sync: TimelineLikesSync,
  ) {}

  async run(tip: number) {
    const deployment = this.store.deployment;
    if (
      !deployment ||
      !Number.isSafeInteger(tip) ||
      tip <= deployment.height ||
      tip - 1 <= this.covered
    )
      return;
    const { network, contract, height } = deployment;
    const base = ACTIVE_NETWORK.middlewareUrl;
    if (network !== ACTIVE_NETWORK.networkId)
      throw new Error('Timeline network mismatch');
    await this.sync.verifyDeployment();
    const key = [network, contract];
    const [state] = await this.db.query(
      `SELECT height,target,cursor FROM timeline_like_coverage
      WHERE network=$1 AND contract=$2`,
      key,
    );
    const from = (state?.height ?? height - 1) + 1;
    const target = state?.target ?? tip - 1;
    if (from > target || target >= tip) return;
    const scope = `gen:${from}-${target}`;
    const initial = `/v3/contracts/logs?contract_id=${contract}&direction=forward&limit=100&scope=${scope}`;
    const cursor = state?.cursor ?? initial;
    const url = resolveMiddlewareNextUrl(cursor, base);
    const resolved = new URL(url);
    const params = resolved.searchParams;
    if (
      resolved.pathname !== new URL(base + '/v3/contracts/logs').pathname ||
      params.get('contract_id') !== contract ||
      params.get('scope') !== scope ||
      params.get('direction') !== 'forward' ||
      params.get('limit') !== '100' ||
      ['contract_id', 'scope', 'direction', 'limit'].some(
        (k) => params.getAll(k).length !== 1,
      )
    ) {
      throw new Error('Invalid timeline coverage cursor');
    }
    const page = await fetchJson(url);
    if (
      !Array.isArray(page?.data) ||
      page.data.length > 100 ||
      (page.next !== null &&
        (typeof page.next !== 'string' ||
          !page.next ||
          page.next === cursor ||
          page.next === url))
    ) {
      throw new Error('Invalid timeline log page');
    }
    const blocks = new Map<string, string>();
    for (const log of page.data) {
      if (
        !/^th_[1-9A-HJ-NP-Za-km-z]+$/.test(log.call_tx_hash) ||
        !Number.isSafeInteger(log.height) ||
        log.height < from ||
        log.height > target ||
        !log.block_hash ||
        log.contract_id !== contract
      )
        throw new Error('Invalid timeline log');
      blocks.set(log.call_tx_hash, log.block_hash);
    }

    if (blocks.size) {
      // MDW contract logs may include events from nested calls. Only the
      // original receipt identifies the actual emitter and its log position.
      const repo = this.db.getRepository(Tx);
      const known = await repo.findBy({ hash: In([...blocks.keys()]) });
      const rows = new Map(known.map((tx) => [tx.hash, tx]));
      const missing = [...blocks.keys()].filter((hash) => {
        const tx = rows.get(hash);
        if (tx && tx.block_hash !== blocks.get(hash))
          throw new Error('Timeline block changed during backfill');
        return !tx || !hasReceipt(tx) || !matchesLikes(tx, contract);
      });
      for (let i = 0; i < missing.length; i += 6) {
        const fetched = await Promise.all(
          missing.slice(i, i + 6).map(async (hash) => {
            const body = await fetchJson(`${base}/v3/transactions/${hash}`);
            const tx = toMdwTx(camelcaseKeysDeep(body) as ITransaction) as Tx;
            if (
              tx.hash !== hash ||
              tx.block_hash !== blocks.get(hash) ||
              !Number.isSafeInteger(tx.block_height) ||
              tx.block_height < from ||
              tx.block_height > target ||
              !hasReceipt(tx) ||
              !matchesLikes(tx, contract)
            ) {
              throw new Error('Inconsistent timeline receipt');
            }
            rows.set(hash, tx);
            return tx;
          }),
        );
        // Keep other plugins' metadata and let shared sync handle reorgs.
        const saved = await repo
          .createQueryBuilder('existing')
          .insert()
          .values(fetched)
          .orUpdate(['raw'], ['hash'], {
            overwriteCondition: {
              where: 'existing.block_hash = EXCLUDED.block_hash',
            },
          })
          .returning(['hash'])
          .execute();
        if (saved.raw.length !== fetched.length)
          throw new Error('Timeline block changed during backfill');
      }
      const result = await this.sync.processBatch([...rows.values()]);
      if (result.failed.length) throw result.failed[0].error;
    }

    // Commit progress last. Replaying a page after a crash is idempotent.
    const nextHeight = page.next ? from - 1 : target;
    await this.db.query(
      `INSERT INTO timeline_like_coverage AS s
      (network, contract, height, target, cursor, ready) VALUES ($1,$2,$3,$4,$5,$5::text IS NULL)
      ON CONFLICT (network,contract) DO UPDATE SET height=excluded.height, target=excluded.target,
      cursor=excluded.cursor, ready=s.ready OR excluded.ready
      WHERE s.height=$6 AND s.cursor IS NOT DISTINCT FROM $7`,
      [
        ...key,
        nextHeight,
        page.next ? target : null,
        page.next,
        from - 1,
        state?.cursor ?? null,
      ],
    );
    this.covered = nextHeight;
  }
}
