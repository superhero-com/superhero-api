import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Encoding, isAddressValid } from '@aeternity/aepp-sdk';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import {
  parseSignature,
  postDigest,
  verifyPostSignature,
} from '../social/utils/post-digest.util';
import {
  MAX_AHEAD_MS,
  MAX_TITLE_BYTES,
  MAX_WAITING_PER_AUTHOR,
  MIN_LEAD_MS,
  PAYMENT_MAX_TTL_BLOCKS,
  QUOTE_MARGIN_PERCENT,
  QUOTE_VALID_MS,
  SCHEDULED_POSTS_CONFIG,
  ScheduledPostsConfig,
} from './scheduled-posts.config';
import {
  parseSignedPayment,
  paymentPayload,
  paymentProblem,
} from './scheduled-posts-payment';
import {
  PostRefusedError,
  ScheduledPostsChain,
} from './scheduled-posts-chain.service';
import { ScheduledPostsVault } from './scheduled-posts-vault';

export interface ScheduledPostRow {
  id: string;
  author: string;
  token_hash: string;
  title: string;
  media: string[];
  digest: string;
  publish_at: Date;
  state: string;
  failure: string | null;
  amount: string;
  quote_gas_price: string;
  quote_expires_at: Date;
  signature: Buffer | null;
  signature_key_id: string | null;
  payment_hash: string | null;
  payment_tx: string | null;
  payment_ttl: number | null;
  publish_hash: string | null;
  publish_tx: Buffer | null;
  publish_tx_key_id: string | null;
  publish_ttl: number | null;
  publish_height: number | null;
  published_at: Date | null;
}

/** Who asks: the browser that made the quote, or a signed-in wallet. */
export type Access = { token: string } | { address: string };

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

/** TypeORM returns `[rows, count]` for UPDATE and DELETE. */
export const changed = <T = ScheduledPostRow>(result: any): T[] =>
  Array.isArray(result?.[0]) ? result[0] : result;

/** The most publishing may cost for a post that paid this much. */
export function costCeiling(paid: bigint, maxExtra: bigint): bigint {
  return paid > maxExtra ? paid * 2n : paid + maxExtra;
}

const code = (name: string, message: string) => ({ code: name, message });

/** Kept after the post is gone, see `isRelayedCopy`. */
export const rememberDigest = (
  db: Pick<EntityManager, 'query'>,
  author: string,
  digest: string,
) =>
  db.query(
    `INSERT INTO scheduled_post_digests(author,digest) VALUES($1,$2)
     ON CONFLICT DO NOTHING`,
    [author, digest],
  );

@Injectable()
export class ScheduledPostsService {
  private readonly vault: ScheduledPostsVault;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(SCHEDULED_POSTS_CONFIG)
    private readonly config: ScheduledPostsConfig,
    private readonly chain: ScheduledPostsChain,
  ) {
    this.vault = new ScheduledPostsVault(config.keys);
  }

  describe() {
    const { enabled, paused, network, contract } = this.config;
    return enabled
      ? {
          enabled,
          paused,
          network,
          contract,
          account: this.chain.address,
          minLeadMs: MIN_LEAD_MS,
          maxAheadMs: MAX_AHEAD_MS,
          maxTitleBytes: MAX_TITLE_BYTES,
          paymentMaxTtlBlocks: PAYMENT_MAX_TTL_BLOCKS,
        }
      : { enabled: false };
  }

  private assertOpen() {
    if (this.config.paused)
      throw new ServiceUnavailableException(
        code('paused', 'Scheduling is paused'),
      );
  }

  private publishTime(value: string): Date {
    const at = new Date(value);
    const lead = at.getTime() - Date.now();
    if (!(lead >= MIN_LEAD_MS && lead <= MAX_AHEAD_MS))
      throw new BadRequestException(
        code('time', 'Choose a time from 10 minutes to 90 days ahead'),
      );
    return at;
  }

  private assertText(title: string, media: string[]) {
    // Replies and token posts keep the one tap flow.
    if (media.some((entry) => /^(comment|bcl|bcl-tx):/.test(entry)))
      throw new BadRequestException(
        code('kind', 'Only posts can be scheduled this way'),
      );
    if (
      (!title.trim() && !media.length) ||
      Buffer.byteLength(title) > MAX_TITLE_BYTES
    )
      throw new BadRequestException(
        code('text', 'The post is empty or too long'),
      );
  }

  private async estimate(title: string, media: string[]) {
    try {
      return await this.chain.estimate(title, media);
    } catch (error) {
      if (error instanceof PostRefusedError)
        throw new BadRequestException(
          code('refused', 'The post contract does not accept this text'),
        );
      throw new ServiceUnavailableException(
        code('chain', 'The fee is not available now. Try again shortly'),
      );
    }
  }

  async quote(input: {
    author: string;
    title: string;
    media: string[];
    publishAt: string;
  }) {
    this.assertOpen();
    const { author, title, media } = input;
    if (!isAddressValid(author, Encoding.AccountAddress))
      throw new BadRequestException(code('author', 'Invalid wallet address'));
    this.assertText(title, media);
    const at = this.publishTime(input.publishAt);
    const { cost, gasPrice } = await this.estimate(title, media);
    const amount = (cost * (100n + QUOTE_MARGIN_PERCENT) + 99n) / 100n;
    const id = randomUUID();
    const token = randomBytes(32).toString('hex');
    const digest = postDigest(title, media).toString('hex');
    const [row] = await this.db.query(
      `INSERT INTO scheduled_posts(id,scope,author,token_hash,title,media,digest,
         publish_at,state,amount,quote_gas_price,quote_expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'quoted',$9,$10,$11) RETURNING *`,
      [
        id,
        this.config.scope,
        author,
        sha256(token),
        title,
        JSON.stringify(media),
        digest,
        at,
        amount.toString(),
        gasPrice.toString(),
        new Date(Date.now() + QUOTE_VALID_MS),
      ],
    );
    return {
      ...this.view(row),
      token,
      digest,
      recipient: this.chain.address,
      payload: paymentPayload(id),
      expiresAt: row.quote_expires_at.getTime(),
    };
  }

  /** Never contains the signature or a signed transaction. */
  private view(row: ScheduledPostRow & { outcome?: string | null }) {
    return {
      id: row.id,
      author: row.author,
      title: row.title,
      media: row.media,
      publishAt: row.publish_at.getTime(),
      state: row.state,
      failure: row.failure,
      amount: row.amount,
      paymentHash: row.payment_hash,
      feeOutcome: row.outcome ?? null,
      publishHash: row.publish_hash,
      onChain: row.publish_height !== null,
      publishedAt: row.published_at?.getTime() ?? null,
    };
  }

  private async find(
    id: string,
    access: Access,
    db: Pick<EntityManager, 'query'> = this.db,
    lock = false,
  ): Promise<ScheduledPostRow> {
    const [row] = await db.query(
      `SELECT s.*, (SELECT outcome FROM scheduled_post_payments p
          WHERE p.schedule_id=s.id AND p.problem IS NULL) AS outcome
       FROM scheduled_posts s WHERE s.id=$1 AND s.scope=$2
       ${lock ? 'FOR UPDATE OF s' : ''}`,
      [id, this.config.scope],
    );
    const allowed =
      row &&
      ('token' in access
        ? row.token_hash === sha256(access.token)
        : row.author === access.address);
    // The same answer for a foreign post as for none.
    if (!allowed)
      throw new NotFoundException(code('missing', 'Scheduled post not found'));
    return row;
  }

  async get(id: string, access: Access) {
    return this.view(await this.find(id, access));
  }

  async list(author: string) {
    const rows = await this.db.query(
      `SELECT s.*, p.outcome FROM scheduled_posts s
       LEFT JOIN scheduled_post_payments p
         ON p.schedule_id=s.id AND p.problem IS NULL
       WHERE s.scope=$1 AND s.author=$2 AND s.state<>'quoted'
       ORDER BY s.publish_at DESC LIMIT 200`,
      [this.config.scope, author],
    );
    return rows.map((row) => this.view(row));
  }

  private seal(
    row: { id: string; author: string },
    title: string,
    media: string[],
    value: string,
  ) {
    const signature = parseSignature(value);
    if (!signature || !verifyPostSignature(row.author, title, media, signature))
      throw new BadRequestException(
        code('signature', 'The signature does not match this post'),
      );
    return this.vault.seal('signature', row.id, row.author, signature);
  }

  /**
   * First with the post signature alone, before anyone pays. Then with the
   * signed payment, before it is sent: from then on this server can find and
   * finish the payment without the browser.
   */
  async approve(
    id: string,
    access: Access,
    input: { signature: string; payment?: string },
  ) {
    this.assertOpen();
    const height = input.payment ? await this.chain.height() : 0;
    return this.db.transaction(async (db) => {
      const row = await this.find(id, access, db, true);
      const payment = input.payment
        ? parseSignedPayment(input.payment, this.config.network)
        : undefined;
      if (input.payment && !payment)
        throw new BadRequestException(
          code('payment', 'The payment is not signed correctly'),
        );
      // The answer to the first request was lost.
      if (payment && row.payment_hash === payment.hash) return this.view(row);
      if (row.state !== 'quoted')
        throw new ConflictException(
          code('state', 'This post already has a payment'),
        );
      if (row.quote_expires_at.getTime() <= Date.now())
        throw new ConflictException(code('expired', 'The fee has expired'));
      if (row.publish_at.getTime() <= Date.now())
        throw new ConflictException(code('time', 'Choose a later time'));
      const sealed = this.seal(row, row.title, row.media, input.signature);
      if (!payment) {
        const [saved] = changed(
          await db.query(
            `UPDATE scheduled_posts
             SET signature=$2,signature_key_id=$3,updated_at=now()
             WHERE id=$1 RETURNING *`,
            [id, sealed.data, sealed.keyId],
          ),
        );
        return this.view(saved);
      }
      const problem = paymentProblem(payment, row, this.chain.address);
      if (problem)
        throw new BadRequestException(
          code(problem, 'The payment does not match this post'),
        );
      if (
        payment.ttl <= height ||
        payment.ttl > height + PAYMENT_MAX_TTL_BLOCKS
      )
        throw new BadRequestException(
          code('payment_ttl', 'The payment must expire within two hours'),
        );
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `scheduled-posts:${row.author}`,
      ]);
      const [{ count }] = await db.query(
        `SELECT count(*)::int AS count FROM scheduled_posts
         WHERE scope=$1 AND author=$2
           AND state IN ('awaiting_payment','scheduled','publishing')`,
        [this.config.scope, row.author],
      );
      if (count >= MAX_WAITING_PER_AUTHOR)
        throw new ConflictException(
          code('limit', `You can have ${MAX_WAITING_PER_AUTHOR} posts waiting`),
        );
      const [saved] = changed(
        await db.query(
          `UPDATE scheduled_posts
           SET state='awaiting_payment',signature=$2,signature_key_id=$3,
             payment_hash=$4,payment_tx=$5,payment_ttl=$6,updated_at=now()
           WHERE id=$1 RETURNING *`,
          [
            id,
            sealed.data,
            sealed.keyId,
            payment.hash,
            input.payment,
            payment.ttl,
          ],
        ),
      );
      await rememberDigest(db, row.author, row.digest);
      return this.view(saved);
    });
  }

  async cancel(id: string, access: Access) {
    return this.db.transaction(async (db) => {
      const row = await this.find(id, access, db, true);
      if (row.state === 'cancelled') return this.view(row);
      if (!['quoted', 'awaiting_payment', 'scheduled'].includes(row.state))
        throw new ConflictException(
          code('state', 'This post can no longer be cancelled'),
        );
      // The text was never public, so it goes too.
      await db.query(
        `UPDATE scheduled_posts
         SET state='cancelled',title='',media='[]',failure=NULL,
           signature=NULL,signature_key_id=NULL,updated_at=now()
         WHERE id=$1`,
        [id],
      );
      await db.query(
        `UPDATE scheduled_post_payments SET outcome='undecided',updated_at=now()
         WHERE schedule_id=$1 AND outcome='held'`,
        [id],
      );
      return this.view(await this.find(id, access, db));
    });
  }

  async setTime(id: string, access: Access, publishAt: string) {
    const at = this.publishTime(publishAt);
    return this.edit(id, access, async (db) => {
      await db.query(
        `UPDATE scheduled_posts SET publish_at=$2,failure=NULL,updated_at=now()
         WHERE id=$1`,
        [id, at],
      );
    });
  }

  /** A new text needs a new signature. The paid fee stays with the post. */
  async setText(
    id: string,
    access: Access,
    input: { title: string; media: string[]; signature: string },
  ) {
    const { title, media } = input;
    this.assertText(title, media);
    await this.find(id, access);
    const { cost, gasPrice } = await this.estimate(title, media);
    return this.edit(id, access, async (db, row) => {
      // Compared at the gas price of the quote: a longer text needs a higher
      // fee, a gas price that rose since then does not.
      if (cost * BigInt(row.quote_gas_price) > BigInt(row.amount) * gasPrice)
        throw new ConflictException(
          code('fee', 'This text costs more to post than the fee you paid'),
        );
      const sealed = this.seal(row, title, media, input.signature);
      const digest = postDigest(title, media).toString('hex');
      await db.query(
        `UPDATE scheduled_posts SET title=$2,media=$3,digest=$4,signature=$5,
           signature_key_id=$6,failure=NULL,updated_at=now() WHERE id=$1`,
        [id, title, JSON.stringify(media), digest, sealed.data, sealed.keyId],
      );
      await rememberDigest(db, row.author, digest);
    });
  }

  private edit(
    id: string,
    access: Access,
    apply: (db: EntityManager, row: ScheduledPostRow) => Promise<void>,
  ) {
    this.assertOpen();
    return this.db.transaction(async (db) => {
      const row = await this.find(id, access, db, true);
      if (!['awaiting_payment', 'scheduled'].includes(row.state))
        throw new ConflictException(
          code('state', 'This post can no longer be changed'),
        );
      await apply(db, row);
      return this.view(await this.find(id, access, db));
    });
  }
}
