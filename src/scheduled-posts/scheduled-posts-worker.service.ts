import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import {
  ProfileSpendQueueService,
  SponsorAccountBusyError,
} from '../profile/services/profile-spend-queue.service';
import {
  CONFIRMATIONS,
  CUT_OFF_MS,
  PUBLISH_BATCH,
  QUOTE_KEPT_MS,
  SCHEDULED_POSTS_CONFIG,
  ScheduledPostsConfig,
} from './scheduled-posts.config';
import {
  Found,
  PostRefusedError,
  PreparedPost,
  safeReason,
  ScheduledPostsChain,
} from './scheduled-posts-chain.service';
import {
  paidPostId,
  PaymentProblem,
  paymentProblem,
} from './scheduled-posts-payment';
import {
  changed,
  costCeiling,
  rememberDigest,
  ScheduledPostRow,
} from './scheduled-posts.service';
import { ScheduledPostsVault } from './scheduled-posts-vault';

type Mined = Extract<Found, { state: 'mined' }>;
type FinalState = 'published' | 'missed' | 'failed' | 'payment_failed';

/** Confirms payments, publishes due posts and settles what was sent. */
@Injectable()
export class ScheduledPostsWorker {
  private readonly logger = new Logger(ScheduledPostsWorker.name);
  private readonly vault: ScheduledPostsVault;
  private running = false;
  private scanning = false;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(SCHEDULED_POSTS_CONFIG)
    private readonly config: ScheduledPostsConfig,
    private readonly chain: ScheduledPostsChain,
    private readonly wallets: ProfileSpendQueueService,
  ) {
    this.vault = new ScheduledPostsVault(config.keys);
  }

  @Interval(15_000)
  async tick(): Promise<void> {
    if (!this.config.enabled || this.running) return;
    this.running = true;
    try {
      await this.step('settle posts', () => this.settlePosts());
      await this.step('confirm payments', () => this.confirmPayments());
      await this.step('publish', () => this.publishDue());
    } finally {
      this.running = false;
    }
  }

  /** Finds payments the browser never told us about. */
  @Interval(120_000)
  async scan(): Promise<void> {
    if (!this.config.enabled || this.scanning) return;
    this.scanning = true;
    try {
      await this.step('find payments', () => this.findPayments());
      await this.step('drop old quotes', () => this.dropQuotes());
    } finally {
      this.scanning = false;
    }
  }

  private async step(name: string, work: () => Promise<unknown>) {
    try {
      await work();
    } catch (error) {
      if (error instanceof SponsorAccountBusyError) return;
      this.logger.error(`Could not ${name}: ${safeReason(error)}`);
    }
  }

  private rows(where: string, values: unknown[] = []) {
    return this.db.query(
      `SELECT * FROM scheduled_posts WHERE scope=$1 AND ${where}`,
      [this.config.scope, ...values],
    ) as Promise<ScheduledPostRow[]>;
  }

  // --- Payments

  async confirmPayments() {
    const rows = await this.rows(`state='awaiting_payment' ORDER BY id`);
    if (!rows.length) return;
    const height = await this.chain.height();
    for (const row of rows)
      await this.step('confirm a payment', () => this.confirm(row, height));
  }

  private async confirm(row: ScheduledPostRow, height: number) {
    const found = await this.chain.find(row.payment_hash!);
    if (found.state === 'mined') {
      if (height - found.height >= CONFIRMATIONS)
        await this.recordPayment(row.payment_hash!, found);
      return;
    }
    if (found.state === 'pending') return;
    if (height > row.payment_ttl! + CONFIRMATIONS) {
      // It can never be mined now, so nobody was charged.
      await this.close(this.db.manager, row, 'payment_failed', 'not_mined');
      return;
    }
    // The browser may be gone. The chain takes the same payment only once.
    if (height <= row.payment_ttl!) await this.chain.broadcast(row.payment_tx!);
  }

  /** Books one confirmed payment, once, and says what it paid for. */
  async recordPayment(hash: string, { height, payment }: Mined) {
    await this.db.transaction(async (db) => {
      const named = paidPostId(payment.payload) ?? null;
      const [row]: ScheduledPostRow[] = await db.query(
        `SELECT * FROM scheduled_posts
         WHERE scope=$1 AND (payment_hash=$2 OR id=$3::uuid)
         ORDER BY coalesce(payment_hash=$2,false) DESC LIMIT 1 FOR UPDATE`,
        [this.config.scope, hash, named],
      );
      const problem = await this.problemOf(db, hash, payment, row);
      const waiting =
        !problem && ['quoted', 'awaiting_payment'].includes(row.state);
      const inserted = await db.query(
        `INSERT INTO scheduled_post_payments
           (hash,scope,schedule_id,sender,amount,height,problem,outcome)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT(hash) DO NOTHING RETURNING hash`,
        [
          hash,
          this.config.scope,
          row?.id ?? named,
          payment.sender,
          payment.amount.toString(),
          height,
          problem ?? null,
          waiting ? 'held' : 'undecided',
        ],
      );
      if (!inserted.length) return;
      if (problem) {
        this.logger.warn(`Payment ${hash} pays for no post: ${problem}`);
        if (row?.payment_hash === hash && row.state === 'awaiting_payment')
          await this.close(db, row, 'payment_failed', problem);
        return;
      }
      if (!waiting) return;
      await db.query(
        `UPDATE scheduled_posts
         SET state='scheduled',payment_hash=$2,updated_at=now() WHERE id=$1`,
        [row.id, hash],
      );
      await rememberDigest(db, row.author, row.digest);
    });
  }

  private async problemOf(
    db: EntityManager,
    hash: string,
    payment: Mined['payment'],
    row?: ScheduledPostRow,
  ): Promise<PaymentProblem | undefined> {
    if (!row) return 'no_post';
    const problem = paymentProblem(payment, row, this.chain.address);
    if (problem) return problem;
    const [paid] = await db.query(
      `SELECT 1 FROM scheduled_post_payments
       WHERE schedule_id=$1 AND problem IS NULL AND hash<>$2`,
      [row.id, hash],
    );
    if (paid) return 'extra';
    if (row.payment_hash === hash) return undefined;
    // Another payment is already on its way for this post.
    if (row.payment_hash) return 'extra';
    // Paid without ever sending us the signature: there is nothing to publish.
    return row.state === 'quoted' && !row.signature
      ? 'no_signature'
      : undefined;
  }

  async findPayments() {
    const { hashes, complete } = await this.chain.paymentHashes(
      async (page) => {
        const rows = await this.db.query(
          `SELECT hash FROM scheduled_post_payments WHERE hash=ANY($1::text[])`,
          [page],
        );
        return new Set(rows.map(({ hash }) => hash));
      },
    );
    if (!complete) this.logger.error('More new payments than one scan reads');
    if (!hashes.length) return;
    const height = await this.chain.height();
    // Oldest first, so the first payment for a post is the one that counts. An
    // error or an unconfirmed payment ends the scan: the next one stops at the
    // first page it knows, so nothing older may be left behind.
    for (const hash of [...hashes].reverse()) {
      const found = await this.chain.find(hash);
      if (found.state !== 'mined' || height - found.height < CONFIRMATIONS)
        return;
      await this.recordPayment(hash, found);
    }
  }

  /** Unpaid quotes hold a text and maybe a signature nobody needs any more. */
  dropQuotes() {
    return this.db.query(
      `DELETE FROM scheduled_posts
       WHERE scope=$1 AND state='quoted' AND quote_expires_at<$2`,
      [this.config.scope, new Date(Date.now() - QUOTE_KEPT_MS)],
    );
  }

  // --- Publishing

  async publishDue() {
    const late = await this.rows(`state='scheduled' AND publish_at<$2`, [
      new Date(Date.now() - CUT_OFF_MS),
    ]);
    for (const row of late)
      await this.close(this.db.manager, row, 'missed', row.failure ?? 'late');
    if (this.config.paused) return;
    const [due] = await this.rows(
      `state='scheduled' AND publish_at<=$2 LIMIT 1`,
      [new Date()],
    );
    if (!due) return;
    // One wallet, one nonce order, across every API replica.
    await this.wallets.enqueueSpend(this.config.privateKey, async () => {
      const rows = await this.rows(
        `state='scheduled' AND publish_at<=$2 ORDER BY publish_at,id LIMIT $3`,
        [new Date(), PUBLISH_BATCH],
      );
      for (const row of rows)
        await this.step('publish a post', () => this.publish(row));
    });
  }

  private async publish(row: ScheduledPostRow) {
    const signature = this.vault.open('signature', row.id, row.author, {
      data: row.signature!,
      keyId: row.signature_key_id!,
    });
    let prepared: PreparedPost;
    try {
      prepared = await this.chain.prepare(
        { title: row.title, media: row.media, author: row.author, signature },
        await this.chain.nextNonce(),
      );
    } catch (error) {
      if (!(error instanceof PostRefusedError)) throw error;
      await this.close(this.db.manager, row, 'failed', 'refused');
      return;
    }
    const waitFor = await this.shortfall(row, prepared);
    if (waitFor) {
      if (row.failure !== waitFor)
        this.logger.error(
          waitFor === 'low_balance'
            ? `Posting account ${this.chain.address} is low; scheduled posts are waiting`
            : `Post ${row.id} waits: publishing costs more than its fee allows`,
        );
      // Tried again on every tick until the cut-off.
      await this.db.query(
        `UPDATE scheduled_posts SET failure=$2
         WHERE id=$1 AND state='scheduled'`,
        [row.id, waitFor],
      );
      return;
    }
    const sealed = this.vault.seal(
      'transaction',
      row.id,
      row.author,
      Buffer.from(prepared.tx),
    );
    // The hash is saved before anything is sent. A cancel, a time change, an
    // edit or another worker that came first makes this change nothing.
    const claimed = changed(
      await this.db.query(
        `UPDATE scheduled_posts
         SET state='publishing',failure=NULL,publish_hash=$2,publish_tx=$3,
           publish_tx_key_id=$4,publish_ttl=$5,publish_height=NULL,
           actual_cost=$6,updated_at=now()
         WHERE id=$1 AND state='scheduled' AND digest=$7 AND publish_at<=$8
         RETURNING id`,
        [
          row.id,
          prepared.hash,
          sealed.data,
          sealed.keyId,
          prepared.ttl,
          prepared.cost.toString(),
          row.digest,
          new Date(),
        ],
      ),
    );
    if (claimed.length) await this.chain.broadcast(prepared.tx);
  }

  /** Why the account cannot pay for this post now, without other posts' fees. */
  private async shortfall(
    row: ScheduledPostRow,
    { cost, reserve }: PreparedPost,
  ) {
    const paid = BigInt(row.amount);
    if (cost > costCeiling(paid, this.config.maxExtra)) return 'fee_too_high';
    const { balance } = await this.chain.state();
    const [sums] = await this.db.query(
      `SELECT
         coalesce(sum(actual_cost) FILTER (WHERE state='publishing'),0)::text AS sent,
         coalesce(sum(amount) FILTER (WHERE state='scheduled' AND id<>$2),0)::text AS held
       FROM scheduled_posts WHERE scope=$1`,
      [this.config.scope, row.id],
    );
    const free = balance - BigInt(sums.sent);
    const needed = cost > paid ? reserve + BigInt(sums.held) : reserve;
    return free < needed ? 'low_balance' : undefined;
  }

  async settlePosts() {
    const rows = await this.rows(`state='publishing' ORDER BY updated_at`);
    if (!rows.length) return;
    const height = await this.chain.height();
    for (const row of rows)
      await this.step('settle a post', () => this.settle(row, height));
  }

  private async settle(row: ScheduledPostRow, height: number) {
    const found = await this.chain.find(row.publish_hash!);
    const mined = found.state === 'mined' ? found.height : null;
    if (mined !== row.publish_height)
      await this.db.query(
        `UPDATE scheduled_posts SET publish_height=$2
         WHERE id=$1 AND state='publishing'`,
        [row.id, mined],
      );
    if (mined !== null) {
      if (height - mined < CONFIRMATIONS) return;
      const receipt = await this.chain.receipt(row.publish_hash!);
      if (!receipt) return;
      await this.close(
        this.db.manager,
        row,
        receipt.ok ? 'published' : 'failed',
        receipt.ok ? null : 'refused',
        receipt.cost,
      );
      return;
    }
    if (found.state === 'pending') return;
    if (height <= row.publish_ttl!) {
      // Unknown outcome: only ever send the same transaction again.
      const tx = this.vault.open('transaction', row.id, row.author, {
        data: row.publish_tx!,
        keyId: row.publish_tx_key_id!,
      });
      await this.chain.broadcast(Buffer.from(tx).toString());
      return;
    }
    if (height <= row.publish_ttl! + CONFIRMATIONS) return;
    // It can never be mined now, so a new transaction cannot post twice.
    await this.db.query(
      `UPDATE scheduled_posts
       SET state='scheduled',publish_hash=NULL,publish_tx=NULL,
         publish_tx_key_id=NULL,publish_ttl=NULL,actual_cost=NULL,updated_at=now()
       WHERE id=$1 AND state='publishing' AND publish_hash=$2`,
      [row.id, row.publish_hash],
    );
  }

  /** Ends a post and removes its signature. */
  private async close(
    db: EntityManager,
    row: ScheduledPostRow,
    state: FinalState,
    failure: string | null,
    cost?: bigint,
  ) {
    const closed = changed(
      await db.query(
        `UPDATE scheduled_posts
         SET state=$2,failure=$3,signature=NULL,signature_key_id=NULL,
           publish_tx=NULL,publish_tx_key_id=NULL,actual_cost=$4,
           published_at=$5,updated_at=now()
         WHERE id=$1 AND state=$6 AND publish_at=$7 RETURNING id`,
        [
          row.id,
          state,
          failure,
          cost?.toString() ?? null,
          state === 'published' ? new Date() : null,
          row.state,
          row.publish_at,
        ],
      ),
    );
    if (!closed.length) return;
    // What happens to the fee of a post that was not published is not decided
    // here. The record says who paid and that it is open.
    await db.query(
      `UPDATE scheduled_post_payments SET outcome=$2,updated_at=now()
       WHERE schedule_id=$1 AND problem IS NULL`,
      [row.id, state === 'published' ? 'used' : 'undecided'],
    );
  }
}
