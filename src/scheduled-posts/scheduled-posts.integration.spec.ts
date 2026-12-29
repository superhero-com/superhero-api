import 'dotenv/config';
import {
  buildTx,
  encode,
  Encoding,
  MemoryAccount,
  Tag,
} from '@aeternity/aepp-sdk';
import { Logger } from '@nestjs/common';
import { ScheduledPosts1798534800000 } from '@/migrations/1798534800000-ScheduledPosts';
import { SyncDirectionEnum } from '@/plugins/plugin.interface';
import { ProfileSpendQueueService } from '@/profile/services/profile-spend-queue.service';
import { POST_CONTRACTS } from '@/social/config/post-contracts.config';
import { postDigest } from '@/social/utils/post-digest.util';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import {
  createSocialPlugins,
  postTx,
  SOCIAL_ENTITIES,
} from '@/test/harness/social-plugins';
import { CUT_OFF_MS, scheduledPostsConfig } from './scheduled-posts.config';
import {
  parseSignedPayment,
  Payment,
  paymentPayload,
} from './scheduled-posts-payment';
import { ScheduledPostsService } from './scheduled-posts.service';
import { ScheduledPostsWorker } from './scheduled-posts-worker.service';

const d = process.env.DB_HOST ? describe : describe.skip;

const HOUR = 3_600_000;
const NETWORK = 'ae_mainnet';
const SEED = '11'.repeat(32);
const MINED_AT = 100;
const CONFIRMED_AT = MINED_AT + 2;

/** The chain as this feature sees it. Nothing here can reach a network. */
class FakeChain {
  height_ = MINED_AT;
  cost = 1000n;
  gasPrice = 10n;
  balance = 1_000_000n;
  known = new Map<string, any>();
  spends: string[] = [];
  sent: string[] = [];
  prepared = 0;
  onPrepare: () => Promise<unknown> = async () => undefined;
  onBroadcast: (tx: string) => void = () => undefined;

  constructor(readonly address: string) {}
  height = async () => this.height_;
  state = async () => ({ balance: this.balance, nonce: 0 });
  nextNonce = async () => 1;
  estimate = async (title: string) => ({
    cost: this.cost + BigInt(title.length > 100 ? title.length * 10 : 0),
    gasPrice: this.gasPrice,
  });
  prepare = async (post: { title: string }) => {
    const n = ++this.prepared;
    await this.onPrepare();
    return {
      tx: `tx_${n}_${post.title}`,
      hash: `th_publish${n}`,
      ttl: this.height_ + 5,
      cost: this.cost,
      gasPrice: this.gasPrice,
      reserve: this.cost + 100n,
    };
  };
  broadcast = async (tx: string) => {
    this.sent.push(tx);
    this.onBroadcast(tx);
  };
  find = async (hash: string) => this.known.get(hash) ?? { state: 'missing' };
  receipt = async () => ({ ok: true, cost: this.cost });
  paymentHashes = async (known: (hashes: string[]) => Promise<Set<string>>) => {
    const seen = await known(this.spends);
    return {
      hashes: this.spends.filter((hash) => !seen.has(hash)).reverse(),
      complete: true,
    };
  };

  mine(hash: string, payment?: Partial<Payment>, height = MINED_AT) {
    this.known.set(hash, { state: 'mined', height, payment });
    if (payment) this.spends.push(hash);
  }
}

d('scheduled posts (integration)', () => {
  const config = {
    ...scheduledPostsConfig({
      PROFILE_MEDIA_ENABLED: 'true',
      SCHEDULED_POSTS_PRIVATE_KEY: SEED,
      SCHEDULED_POSTS_ENCRYPTION_KEYS: `k1:${'ab'.repeat(32)}`,
    }),
    network: NETWORK,
    maxExtra: 500n,
  };
  const author = MemoryAccount.generate();
  const stranger = MemoryAccount.generate();
  let db: IsolatedDb;
  let chain: FakeChain;
  let service: ScheduledPostsService;
  let worker: ScheduledPostsWorker;
  let logged: jest.SpyInstance[];

  const newWorker = (settings = config) =>
    new ScheduledPostsWorker(
      db.dataSource,
      settings,
      chain as any,
      new ProfileSpendQueueService(db.dataSource),
    );
  const row = async (id: string) =>
    (
      await db.dataSource.query('SELECT * FROM scheduled_posts WHERE id=$1', [
        id,
      ])
    )[0];
  const payments = () =>
    db.dataSource.query(
      `SELECT hash,schedule_id,sender,amount,problem,outcome
       FROM scheduled_post_payments ORDER BY created_at,hash`,
    );
  const sign = async (title: string, media: string[] = [], by = author) =>
    encode(
      await by.signMessage(postDigest(title, media) as unknown as string),
      Encoding.Signature,
    );
  const quote = (title = 'Hello', media: string[] = []) =>
    service.quote({
      author: author.address,
      title,
      media,
      publishAt: new Date(Date.now() + HOUR).toISOString(),
    });
  type Quote = Awaited<ReturnType<typeof quote>>;

  let nonce = 0;
  /** A signed payment for a quote, right unless `change` makes it wrong. */
  const pay = async (
    { id, amount, recipient }: Quote,
    change: {
      amount?: string;
      recipient?: string;
      by?: MemoryAccount;
      id?: string;
      ttl?: number;
    } = {},
  ) => {
    const by = change.by ?? author;
    const tx = await by.signTransaction(
      buildTx({
        tag: Tag.SpendTx,
        senderId: by.address,
        recipientId: (change.recipient ?? recipient) as `ak_${string}`,
        amount: change.amount ?? amount,
        nonce: ++nonce,
        ttl: change.ttl ?? MINED_AT + 20,
        payload: encode(
          Buffer.from(paymentPayload(change.id ?? id)),
          Encoding.Bytearray,
        ),
      }),
      { networkId: NETWORK },
    );
    return { tx, ...parseSignedPayment(tx, NETWORK)! };
  };

  /** Quote, signature and signed payment, as the browser sends them. */
  const approved = async (title = 'Hello', media: string[] = []) => {
    const quoted = await quote(title, media);
    const signature = await sign(title, media);
    await service.approve(quoted.id, quoted, { signature });
    const payment = await pay(quoted);
    await service.approve(quoted.id, quoted, {
      signature,
      payment: payment.tx,
    });
    return { quoted, payment, signature };
  };
  const scheduled = async (title = 'Hello', media: string[] = []) => {
    const result = await approved(title, media);
    chain.mine(result.payment.hash, result.payment);
    chain.height_ = CONFIRMED_AT;
    await worker.confirmPayments();
    expect((await row(result.quoted.id)).state).toBe('scheduled');
    return result;
  };
  const makeDue = (id: string, ago = 1000) =>
    db.dataSource.query(
      'UPDATE scheduled_posts SET publish_at=$2 WHERE id=$1',
      [id, new Date(Date.now() - ago)],
    );
  const refusedWith = (code: string) => ({ response: { code } });

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: SOCIAL_ENTITIES,
      migrations: [ScheduledPosts1798534800000],
    });
    await db.dataSource.synchronize();
    await db.dataSource.runMigrations();
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query(
      `TRUNCATE scheduled_posts,scheduled_post_payments,scheduled_post_digests,
         posts,topics,post_topics CASCADE`,
    );
    logged = (['error', 'warn', 'log', 'debug'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation(() => {}),
    );
    chain = new FakeChain(
      new ProfileSpendQueueService().getRewardAccount(SEED, 'X').address,
    );
    service = new ScheduledPostsService(db.dataSource, config, chain as any);
    worker = newWorker();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('signature', () => {
    it('is refused from another account or for another text', async () => {
      const quoted = await quote();
      for (const signature of [
        await sign('Hello', [], stranger),
        await sign('Hello!'),
      ])
        await expect(
          service.approve(quoted.id, quoted, { signature }),
        ).rejects.toMatchObject(refusedWith('signature'));
      expect((await row(quoted.id)).signature).toBeNull();
    });

    it('is stored encrypted and never returned or logged', async () => {
      const { quoted, signature, payment } = await scheduled('Secret soon');
      const raw = Buffer.from(
        await author.signMessage(
          postDigest('Secret soon', []) as unknown as string,
        ),
      );
      const stored = await row(quoted.id);
      expect(stored.signature.includes(raw)).toBe(false);
      // The errors of the SDK repeat the transaction they are about.
      chain.onBroadcast = (tx) => {
        throw new Error(`refused ${tx} ${signature}`);
      };
      await makeDue(quoted.id);
      await worker.tick();
      const said = JSON.stringify([
        await service.get(quoted.id, quoted),
        await service.list(author.address),
        logged.map(({ mock }) => mock.calls),
      ]);
      expect(logged[0]).toHaveBeenCalled();
      for (const secret of [
        signature,
        raw.toString('hex'),
        raw.toString('base64'),
        payment.tx,
        'tx_1_',
        quoted.token,
      ])
        expect(said).not.toContain(secret);
    });

    it('is deleted when the post is published, cancelled or missed', async () => {
      const [published, cancelled, missed] = [
        await scheduled('one'),
        await scheduled('two'),
        await scheduled('three'),
      ].map(({ quoted }) => quoted);
      await service.cancel(cancelled.id, cancelled);
      await makeDue(missed.id, CUT_OFF_MS + 1000);
      await makeDue(published.id);
      await worker.tick();
      chain.mine((await row(published.id)).publish_hash);
      await worker.tick();
      for (const [{ id }, state] of [
        [published, 'published'],
        [cancelled, 'cancelled'],
        [missed, 'missed'],
      ] as const)
        expect(await row(id)).toMatchObject({
          state,
          signature: null,
          publish_tx: null,
        });
    });
  });

  describe('payment', () => {
    it.each<[string, (quoted: Quote) => Parameters<typeof pay>[1]]>([
      ['too_small', ({ amount }) => ({ amount: String(BigInt(amount) - 1n) })],
      ['wrong_sender', () => ({ by: stranger })],
      ['wrong_recipient', () => ({ recipient: stranger.address })],
      ['wrong_post', () => ({ id: '0b0f7f0e-8f0c-4c1e-9a51-3a5f2f1f8c11' })],
      ['payment_ttl', () => ({ ttl: 0 })],
      ['payment_ttl', () => ({ ttl: MINED_AT + 41 })],
    ])('is refused before it is sent: %s', async (code, change) => {
      const quoted = await quote();
      const { tx } = await pay(quoted, change(quoted));
      await expect(
        service.approve(quoted.id, quoted, {
          signature: await sign('Hello'),
          payment: tx,
        }),
      ).rejects.toMatchObject(refusedWith(code));
      expect((await row(quoted.id)).state).toBe('quoted');
    });

    it.each<[string, Partial<Payment>]>([
      ['too_small', { amount: 1n }],
      ['wrong_sender', { sender: 'ak_other' }],
    ])(
      'found on chain counts for nothing but is recorded: %s',
      async (problem, change) => {
        const quoted = await quote();
        await service.approve(quoted.id, quoted, {
          signature: await sign('Hello'),
        });
        const payment = { ...(await pay(quoted)), ...change };
        chain.mine('th_wrong', payment);
        chain.height_ = CONFIRMED_AT;
        await worker.findPayments();
        expect((await row(quoted.id)).state).toBe('quoted');
        expect(await payments()).toEqual([
          {
            hash: 'th_wrong',
            schedule_id: quoted.id,
            sender: payment.sender,
            amount: payment.amount.toString(),
            problem,
            outcome: 'undecided',
          },
        ]);
      },
    );

    it('does not schedule the post before it is confirmed', async () => {
      const { quoted, payment } = await approved();
      const state = async () => (await service.get(quoted.id, quoted)).state;
      expect(await state()).toBe('awaiting_payment');
      chain.known.set(payment.hash, { state: 'pending' });
      await worker.tick();
      expect(await state()).toBe('awaiting_payment');
      chain.mine(payment.hash, payment);
      chain.height_ = CONFIRMED_AT - 1;
      await worker.tick();
      expect(await state()).toBe('awaiting_payment');
      chain.height_ = CONFIRMED_AT;
      await worker.tick();
      expect(await state()).toBe('scheduled');
    });

    it('is not due before it is confirmed, however late it is', async () => {
      const { quoted } = await approved();
      await makeDue(quoted.id);
      await worker.tick();
      expect(chain.prepared).toBe(0);
    });

    it('is sent by the server when the tab closed after signing', async () => {
      const { payment } = await approved();
      await worker.confirmPayments();
      expect(chain.sent).toEqual([payment.tx]);
    });

    it('is found on chain when the API was down after paying', async () => {
      const quoted = await quote();
      await service.approve(quoted.id, quoted, {
        signature: await sign('Hello'),
      });
      const payment = await pay(quoted);
      chain.mine(payment.hash, payment);
      chain.height_ = CONFIRMED_AT;
      await worker.scan();
      await worker.scan();
      expect(await row(quoted.id)).toMatchObject({
        state: 'scheduled',
        payment_hash: payment.hash,
      });
      expect(await payments()).toMatchObject([
        { hash: payment.hash, problem: null, outcome: 'held' },
      ]);
    });

    it('that left the chain again is resent, then given up uncharged', async () => {
      const { quoted, payment } = await approved();
      chain.mine(payment.hash, payment);
      chain.height_ = CONFIRMED_AT - 1;
      await worker.confirmPayments();
      chain.known.clear();
      await worker.confirmPayments();
      expect(chain.sent).toEqual([payment.tx]);
      chain.height_ = payment.ttl + 3;
      await worker.confirmPayments();
      expect(await row(quoted.id)).toMatchObject({
        state: 'payment_failed',
        failure: 'not_mined',
        signature: null,
      });
      expect(await payments()).toEqual([]);
    });

    it('counts once: a second tab cannot attach another one', async () => {
      const { quoted, signature, payment } = await approved();
      const second = await pay(quoted);
      await expect(
        service.approve(quoted.id, quoted, { signature, payment: second.tx }),
      ).rejects.toMatchObject(refusedWith('state'));
      // The same one again is an answer that got lost, not a second payment.
      await expect(
        service.approve(quoted.id, quoted, { signature, payment: payment.tx }),
      ).resolves.toMatchObject({ paymentHash: payment.hash });
      chain.mine(payment.hash, payment);
      chain.mine(second.hash, second);
      chain.height_ = CONFIRMED_AT;
      await worker.confirmPayments();
      await worker.findPayments();
      expect(await payments()).toMatchObject([
        { hash: payment.hash, problem: null, outcome: 'held' },
        { hash: second.hash, problem: 'extra', outcome: 'undecided' },
      ]);
    });

    it('of two tabs at once is accepted from one', async () => {
      const quoted = await quote();
      const signature = await sign('Hello');
      const both = await Promise.all([pay(quoted), pay(quoted)]);
      const results = await Promise.allSettled(
        both.map(({ tx }) =>
          service.approve(quoted.id, quoted, { signature, payment: tx }),
        ),
      );
      expect(results.map(({ status }) => status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
    });

    it('never pays for a second post', async () => {
      const first = await scheduled('first');
      const other = await quote('second');
      await expect(
        service.approve(other.id, other, {
          signature: await sign('second'),
          payment: first.payment.tx,
        }),
      ).rejects.toMatchObject(refusedWith('wrong_post'));
    });

    it('is recorded when its quote is long gone', async () => {
      const quoted = await quote();
      await db.dataSource.query('DELETE FROM scheduled_posts');
      const payment = await pay(quoted);
      chain.mine(payment.hash, payment);
      chain.height_ = CONFIRMED_AT;
      await worker.findPayments();
      expect(await payments()).toMatchObject([
        {
          schedule_id: quoted.id,
          sender: author.address,
          problem: 'no_post',
          outcome: 'undecided',
        },
      ]);
    });

    it('is refused after the quote ended', async () => {
      const quoted = await quote();
      await db.dataSource.query(
        `UPDATE scheduled_posts SET quote_expires_at=now()-interval '1 second'`,
      );
      await expect(
        service.approve(quoted.id, quoted, {
          signature: await sign('Hello'),
          payment: (await pay(quoted)).tx,
        }),
      ).rejects.toMatchObject(refusedWith('expired'));
    });
  });

  describe('publishing', () => {
    it('happens once with two workers and records the fee as used', async () => {
      const { quoted, payment } = await scheduled();
      await makeDue(quoted.id);
      const other = newWorker();
      await Promise.all([worker.tick(), other.tick()]);
      await Promise.all([worker.tick(), other.tick()]);
      expect(new Set(chain.sent)).toEqual(new Set(['tx_1_Hello']));
      const { publish_hash } = await row(quoted.id);
      chain.mine(publish_hash);
      await Promise.all([worker.tick(), other.tick()]);
      expect(await row(quoted.id)).toMatchObject({
        state: 'published',
        actual_cost: '1000',
      });
      expect(await payments()).toMatchObject([
        { hash: payment.hash, outcome: 'used' },
      ]);
    });

    it('saves the hash first, and after a crash only repeats that transaction', async () => {
      const { quoted } = await scheduled();
      await makeDue(quoted.id);
      let savedBefore: string | undefined;
      chain.onBroadcast = () => {
        throw new Error('connection lost');
      };
      const broadcast = chain.broadcast;
      chain.broadcast = async (tx) => {
        savedBefore ??= (await row(quoted.id)).publish_hash;
        return broadcast(tx);
      };
      await worker.tick();
      expect(savedBefore).toBe('th_publish1');
      const restarted = newWorker();
      await restarted.tick();
      expect(chain.prepared).toBe(1);
      expect(chain.sent).toEqual(['tx_1_Hello', 'tx_1_Hello']);
      // It did arrive the first time.
      chain.mine('th_publish1', undefined, chain.height_ - 2);
      await restarted.tick();
      expect((await row(quoted.id)).state).toBe('published');
      expect(chain.sent).toHaveLength(2);
    });

    it('signs a new transaction only once the old one can never be mined', async () => {
      const { quoted } = await scheduled();
      await makeDue(quoted.id);
      await worker.tick();
      const { publish_ttl } = await row(quoted.id);
      chain.height_ = publish_ttl + 2;
      await worker.tick();
      expect(chain.prepared).toBe(1);
      chain.height_ = publish_ttl + 3;
      await worker.tick();
      expect(chain.prepared).toBe(2);
      expect((await row(quoted.id)).publish_hash).toBe('th_publish2');
    });

    it('gives a cancel one clear result', async () => {
      const early = (await scheduled('early')).quoted;
      await makeDue(early.id);
      // The cancel arrives while the transaction is being prepared.
      chain.onPrepare = () => service.cancel(early.id, early);
      await worker.tick();
      expect((await row(early.id)).state).toBe('cancelled');
      expect(chain.sent).toEqual([]);

      chain.onPrepare = async () => undefined;
      const late = (await scheduled('late')).quoted;
      await makeDue(late.id);
      await worker.tick();
      await expect(service.cancel(late.id, late)).rejects.toMatchObject(
        refusedWith('state'),
      );
      expect((await row(late.id)).state).toBe('publishing');
    });

    it('marks a post missed after the cut-off instead of posting late', async () => {
      const { quoted } = await scheduled();
      await makeDue(quoted.id, CUT_OFF_MS + 1000);
      await worker.tick();
      expect(await row(quoted.id)).toMatchObject({
        state: 'missed',
        failure: 'late',
      });
      expect(chain.sent).toEqual([]);
      expect(await payments()).toMatchObject([{ outcome: 'undecided' }]);
    });

    it('stops while paused', async () => {
      const { quoted } = await scheduled();
      await makeDue(quoted.id);
      const paused = { ...config, paused: true };
      await newWorker(paused).tick();
      expect(chain.sent).toEqual([]);
      const closed = new ScheduledPostsService(
        db.dataSource,
        paused,
        chain as any,
      );
      await expect(
        closed.quote({
          author: author.address,
          title: 'x',
          media: [],
          publishAt: new Date(Date.now() + HOUR).toISOString(),
        }),
      ).rejects.toMatchObject(refusedWith('paused'));
      // Leaving stays possible.
      await expect(closed.cancel(quoted.id, quoted)).resolves.toMatchObject({
        state: 'cancelled',
      });
    });
  });

  describe('a gas price that rose after paying', () => {
    // Paid 1250, so publishing may cost up to 2500.
    it('is covered by the account when it has more than other posts paid', async () => {
      const { quoted } = await scheduled('one');
      await scheduled('two');
      await makeDue(quoted.id);
      chain.cost = 2000n;
      chain.balance = 2100n + 1250n - 1n;
      await worker.tick();
      expect(chain.sent).toEqual([]);
      expect((await row(quoted.id)).failure).toBe('low_balance');
      expect(logged[0]).toHaveBeenCalledWith(
        expect.stringContaining('is low; scheduled posts are waiting'),
      );
      chain.balance += 1n;
      await worker.tick();
      expect(chain.sent).toHaveLength(1);
    });

    it('waits above the limit and publishes when it falls again', async () => {
      const { quoted } = await scheduled();
      await makeDue(quoted.id);
      chain.cost = 2501n;
      await worker.tick();
      await worker.tick();
      expect(chain.sent).toEqual([]);
      expect(await row(quoted.id)).toMatchObject({
        state: 'scheduled',
        failure: 'fee_too_high',
      });
      expect(logged[0]).toHaveBeenCalledTimes(1);
      chain.cost = 2500n;
      await worker.tick();
      expect(chain.sent).toHaveLength(1);
    });
  });

  describe('changes', () => {
    it('need the browser that scheduled it or its wallet', async () => {
      const { quoted } = await scheduled();
      const time = new Date(Date.now() + 2 * HOUR).toISOString();
      for (const access of [
        { address: stranger.address },
        { token: '0'.repeat(64) },
      ]) {
        const missing = refusedWith('missing');
        await expect(service.get(quoted.id, access)).rejects.toMatchObject(
          missing,
        );
        await expect(service.cancel(quoted.id, access)).rejects.toMatchObject(
          missing,
        );
        await expect(
          service.setTime(quoted.id, access, time),
        ).rejects.toMatchObject(missing);
      }
      expect(await service.list(stranger.address)).toEqual([]);
      await expect(
        service.setTime(quoted.id, { address: author.address }, time),
      ).resolves.toMatchObject({ publishAt: Date.parse(time) });
    });

    it('of the time keep the signature and the payment', async () => {
      const { quoted, payment } = await scheduled();
      const before = await row(quoted.id);
      await service.setTime(
        quoted.id,
        quoted,
        new Date(Date.now() + 5 * HOUR).toISOString(),
      );
      expect(await row(quoted.id)).toMatchObject({
        state: 'scheduled',
        signature: before.signature,
        payment_hash: payment.hash,
      });
    });

    it('of the text need a new signature and reuse the payment', async () => {
      const { quoted, payment, signature } = await scheduled();
      const before = await row(quoted.id);
      await expect(
        service.setText(quoted.id, quoted, {
          title: 'Changed',
          media: [],
          signature,
        }),
      ).rejects.toMatchObject(refusedWith('signature'));
      // Dearer gas alone must not ask for more money.
      chain.cost *= 3n;
      chain.gasPrice *= 3n;
      await service.setText(quoted.id, quoted, {
        title: 'Changed',
        media: [],
        signature: await sign('Changed'),
      });
      const after = await row(quoted.id);
      expect(after).toMatchObject({
        state: 'scheduled',
        title: 'Changed',
        payment_hash: payment.hash,
      });
      expect(after.signature).not.toEqual(before.signature);
      const long = 'x'.repeat(200);
      await expect(
        service.setText(quoted.id, quoted, {
          title: long,
          media: [],
          signature: await sign(long),
        }),
      ).rejects.toMatchObject(refusedWith('fee'));
    });

    it('of the text win over a transaction that is being prepared', async () => {
      const { quoted } = await scheduled();
      await makeDue(quoted.id);
      const signature = await sign('Changed');
      chain.onPrepare = () => {
        chain.onPrepare = async () => undefined;
        return service.setText(quoted.id, quoted, {
          title: 'Changed',
          media: [],
          signature,
        });
      };
      await worker.tick();
      expect(chain.sent).toEqual([]);
      await worker.tick();
      expect(chain.sent).toEqual(['tx_2_Changed']);
    });

    it('leave the fee of a cancelled post open and remove its text', async () => {
      const { quoted, payment } = await scheduled('Private plan');
      const view = await service.cancel(quoted.id, quoted);
      expect(view).toMatchObject({
        state: 'cancelled',
        title: '',
        feeOutcome: 'undecided',
      });
      expect(await payments()).toMatchObject([
        {
          hash: payment.hash,
          sender: author.address,
          amount: quoted.amount,
          outcome: 'undecided',
        },
      ]);
    });

    it('record a payment that is mined after a cancel', async () => {
      const { quoted, payment } = await approved();
      await service.cancel(quoted.id, quoted);
      chain.mine(payment.hash, payment);
      chain.height_ = CONFIRMED_AT;
      await worker.tick();
      await worker.scan();
      expect((await row(quoted.id)).state).toBe('cancelled');
      expect(await payments()).toMatchObject([
        { hash: payment.hash, problem: null, outcome: 'undecided' },
      ]);
    });
  });

  describe('indexing', () => {
    const RELAYER = MemoryAccount.generate().address;
    const relayed = (id: number, title: string, by: string, hash?: string) => {
      const tx = postTx(id, RELAYER, title) as any;
      return {
        ...tx,
        hash: hash ?? tx.hash,
        function: 'post_without_tip_sig',
        micro_time: String(Date.now() + 1000),
        raw: {
          ...tx.raw,
          returnType: 'ok',
          arguments: [
            ...tx.raw.arguments,
            { type: 'address', value: by },
            { type: 'bytes', value: 'ba_' },
          ],
        },
      };
    };
    const index = async (...txs: any[]) => {
      const { failed } = await createSocialPlugins(
        db.dataSource,
      ).social.processBatch(txs, SyncDirectionEnum.Live);
      expect(failed).toEqual([]);
    };
    const shown = () =>
      db.dataSource.query(
        'SELECT tx_hash,sender_address FROM posts ORDER BY tx_hash',
      );

    it('shows a relayed post under its author, a direct one under its caller', async () => {
      await index(
        relayed(1, 'by the author', author.address),
        postTx(2, RELAYER, 'direct'),
      );
      expect(await shown()).toEqual([
        { tx_hash: 'th_post1', sender_address: author.address },
        { tx_hash: 'th_post2', sender_address: RELAYER },
      ]);
    });

    it('ignores a relayed call the contract refused', async () => {
      const tx = relayed(1, 'forged', author.address);
      await index({ ...tx, raw: { ...tx.raw, returnType: 'revert' } });
      expect(await shown()).toEqual([]);
    });

    it('shows our own transaction and no copy of it, also after a cancel', async () => {
      const { quoted } = await scheduled('Launch');
      await index(relayed(1, 'Launch', author.address, 'th_early_copy'));
      expect(await shown()).toEqual([]);
      await makeDue(quoted.id);
      await worker.tick();
      const { publish_hash } = await row(quoted.id);
      await index(
        relayed(2, 'Launch', author.address, publish_hash),
        relayed(3, 'Launch', author.address, 'th_second_copy'),
      );
      expect(await shown()).toEqual([
        { tx_hash: publish_hash, sender_address: author.address },
      ]);

      const { quoted: dropped } = await scheduled('Never mind');
      await service.cancel(dropped.id, dropped);
      await index(relayed(4, 'Never mind', author.address, 'th_after_cancel'));
      expect(await shown()).toHaveLength(1);
    });
  });
});

d('ScheduledPosts migration (integration)', () => {
  it('corrects old relayed posts and goes down again', async () => {
    const db = await createIsolatedDatabase({
      entities: SOCIAL_ENTITIES,
      migrations: [ScheduledPosts1798534800000],
    });
    try {
      await db.dataSource.synchronize();
      const contract = POST_CONTRACTS[0].contractAddress;
      const add = async (n: number, type: string, returnType: string) => {
        await db.dataSource.query(
          `INSERT INTO posts(id,tx_hash,tx_args,sender_address,contract_address,
             type,content,total_comments)
           VALUES($1,$2,'[]','ak_caller',$3,$4,'text',0)`,
          [`${n}_v3`, `th_${n}`, contract, type],
        );
        await db.dataSource.query(
          `INSERT INTO txs(hash,block_hash,block_height,micro_index,micro_time,
             signatures,type,function,contract_id,caller_id,raw)
           VALUES($1,'mh_',1,0,1,'[]','ContractCallTx',$2,$3,'ak_caller',$4)`,
          [
            `th_${n}`,
            type,
            contract,
            JSON.stringify({
              returnType,
              arguments: [
                { value: 'text' },
                { value: [] },
                { value: 'ak_author' },
              ],
            }),
          ],
        );
      };
      await add(1, 'post_without_tip_sig', 'ok');
      await add(2, 'post_without_tip', 'ok');
      await add(3, 'post_without_tip_sig', 'revert');
      const senders = async () =>
        (
          await db.dataSource.query(
            'SELECT sender_address FROM posts ORDER BY id',
          )
        ).map(({ sender_address }) => sender_address);
      const tables = async () =>
        (
          await db.dataSource.query(
            `SELECT count(*)::int AS count FROM pg_tables
             WHERE tablename LIKE 'scheduled_post%'`,
          )
        )[0].count;

      await db.dataSource.runMigrations();
      expect(await senders()).toEqual(['ak_author', 'ak_caller', 'ak_caller']);
      expect(await tables()).toBe(3);
      await db.dataSource.undoLastMigration();
      expect(await senders()).toEqual(['ak_caller', 'ak_caller', 'ak_caller']);
      expect(await tables()).toBe(0);
      await db.dataSource.runMigrations();
      expect(await tables()).toBe(3);
    } finally {
      await db.drop();
    }
  }, 60_000);
});
