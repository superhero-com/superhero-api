import { Injectable, Logger } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import camelcaseKeysDeep from 'camelcase-keys-deep';
import { ACTIVE_NETWORK } from '@/configs/network';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { toMdwTx } from '@/mdw-sync/utils/to-mdw-tx';
import { fetchJson, resolveMiddlewareNextUrl } from '@/utils/common';
import { mapWithConcurrency } from '@/utils/concurrency.util';
import { ITransaction } from '@/utils/types';
import { TimelineLikesStore } from './timeline-likes.store';
import {
  hasLog,
  LikeEvent,
  LogRow,
  receiptEvents,
  rowEvents,
} from './timeline-likes.events';

const LOGS_PATH = '/v3/contracts/logs';
const FETCH_CONCURRENCY = 6;

// The global historical scan may already have passed this deployment when the
// plugin is enabled. Close gaps in the shared catch-up loop, one page per tick.
@Injectable()
export class TimelineLikesBackfill {
  private readonly logger = new Logger(TimelineLikesBackfill.name);
  private covered = -1;

  constructor(
    private readonly db: DataSource,
    private readonly store: TimelineLikesStore,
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
    const { contract, height } = deployment;
    const [state] = await this.db.query(
      'SELECT height, target, cursor FROM timeline_like_coverage WHERE contract = $1',
      [contract],
    );
    const from = (state?.height ?? height - 1) + 1;
    const target = state?.target ?? tip - 1;
    if (from > target || target >= tip) return;
    const scope = `gen:${from}-${target}`;
    const url = this.pageUrl(
      state?.cursor ??
        `${LOGS_PATH}?contract_id=${contract}&direction=forward&limit=100&scope=${scope}`,
      contract,
      scope,
    );
    const page = await fetchJson(url);
    if (
      !Array.isArray(page?.data) ||
      page.data.length > 100 ||
      (page.next !== null && (typeof page.next !== 'string' || !page.next))
    )
      throw new Error('Invalid timeline log page');
    // Checked before it is saved: a stored cursor is the only way forward.
    if (page.next && this.pageUrl(page.next, contract, scope) === url)
      throw new Error('Timeline coverage cursor did not advance');

    await this.index(page.data, contract, from, target);

    // Commit progress last. Replaying a page after a crash is idempotent.
    const nextHeight = page.next ? from - 1 : target;
    await this.db.query(
      `INSERT INTO timeline_like_coverage AS s (contract, height, target, cursor)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (contract) DO UPDATE SET
        height = excluded.height, target = excluded.target, cursor = excluded.cursor
      WHERE s.height = $5 AND s.cursor IS NOT DISTINCT FROM $6`,
      [
        contract,
        nextHeight,
        page.next ? target : null,
        page.next,
        from - 1,
        state?.cursor ?? null,
      ],
    );
    this.covered = nextHeight;
  }

  private pageUrl(cursor: string, contract: string, scope: string): string {
    const base = ACTIVE_NETWORK.middlewareUrl;
    const url = new URL(resolveMiddlewareNextUrl(cursor, base)!);
    const expected = {
      contract_id: contract,
      scope,
      direction: 'forward',
      limit: '100',
    };
    if (
      url.pathname !== new URL(base + LOGS_PATH).pathname ||
      Object.entries(expected).some(
        ([key, value]) => url.searchParams.getAll(key).join() !== value,
      )
    )
      throw new Error('Invalid timeline coverage cursor');
    return url.toString();
  }

  private async index(
    page: LogRow[],
    contract: string,
    from: number,
    target: number,
  ) {
    const rowsByTx = new Map<string, LogRow[]>();
    for (const row of page) {
      if (
        !/^th_[1-9A-HJ-NP-Za-km-z]+$/.test(row.call_tx_hash) ||
        !Number.isSafeInteger(row.height) ||
        row.height < from ||
        row.height > target ||
        !row.block_hash ||
        row.contract_id !== contract
      )
        throw new Error('Invalid timeline log');
      // Emitted by another contract that the likes contract called.
      if (row.ext_caller_contract_id) continue;
      const rows = rowsByTx.get(row.call_tx_hash) ?? [];
      rowsByTx.set(row.call_tx_hash, [...rows, row]);
    }

    const repo = this.db.getRepository(Tx);
    const known = await repo.findBy({ hash: In([...rowsByTx.keys()]) });
    const stored = new Map(known.map((tx) => [tx.hash, tx]));
    const txs = await mapWithConcurrency(
      [...rowsByTx.values()],
      FETCH_CONCURRENCY,
      async ([{ call_tx_hash, block_hash }]) => {
        const tx = stored.get(call_tx_hash);
        return tx?.block_hash === block_hash && hasLog(tx)
          ? tx
          : this.fetchTx(call_tx_hash, block_hash);
      },
    );
    for (const tx of txs) {
      // Also refreshes a row left behind by a re-mine that the shared sync no
      // longer looks at; waiting for it to change would stall here for good.
      if (tx !== stored.get(tx.hash)) {
        await repo.upsert(
          { ...tx },
          { conflictPaths: ['hash'], skipUpdateIfNoValuesChanged: true },
        );
      }
      await this.indexTx(tx, rowsByTx.get(tx.hash)!, contract);
    }
  }

  private async fetchTx(hash: string, blockHash: string): Promise<Tx> {
    const body = await fetchJson(
      `${ACTIVE_NETWORK.middlewareUrl}/v3/transactions/${hash}`,
    );
    const tx = toMdwTx(camelcaseKeysDeep(body) as ITransaction) as Tx;
    if (tx.hash !== hash || tx.block_hash !== blockHash)
      throw new Error('Timeline block changed during backfill');
    return tx;
  }

  private async indexTx(tx: Tx, rows: LogRow[], contract: string) {
    // The middleware leaves the log out of a sponsored contract creation.
    const complete = hasLog(tx);
    let events: LikeEvent[];
    try {
      events = complete ? receiptEvents(tx, contract) : rowEvents(rows);
    } catch (error: any) {
      // It would fail the same way on every retry and hold up all later likes.
      this.logger.warn(
        `Skipping unreadable timeline transaction ${tx.hash}: ${error.message}`,
      );
      return;
    }
    // One transaction's rows can continue on the next page, so only add them.
    const written = complete
      ? await this.store.replace(tx, events)
      : await this.store.add(tx, events);
    if (!written) throw new Error('Timeline block changed during backfill');
  }
}
