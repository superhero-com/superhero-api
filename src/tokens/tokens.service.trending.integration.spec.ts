import 'dotenv/config';
import { Logger, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Account } from '@/account/entities/account.entity';
import { TRENDING_SCORE_CONFIG } from '@/configs/constants';
import { PostReadsDaily } from '@/social/entities/post-reads.entity';
import { Post } from '@/social/entities/post.entity';
import { stopClock } from '@/test/harness/clock';
import {
  createIsolatedDatabase,
  IsolatedDb,
  refuseWrites,
} from '@/test/harness/db';
import { FakeQueue } from '@/test/harness/fake-queue';
import { SOCIAL_ENTITIES } from '@/test/harness/social-plugins';
import { Tip } from '@/tipping/entities/tip.entity';
import { Transaction } from '@/transactions/entities/transaction.entity';
import { Token } from './entities/token.entity';
import { TokensService } from './tokens.service';

const d = process.env.DB_HOST ? describe : describe.skip;

const NOON = new Date('2026-12-22T12:00:00Z');
const HOUR = 3_600_000;
const { CAPS, DECAY, GROUP_WEIGHTS, SOCIAL_WEIGHTS, TRADING_WEIGHTS } =
  TRENDING_SCORE_CONFIG;

d('TokensService trending scores (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let queue: FakeQueue<{ symbol: string }>;
  let service: TokensService;
  let rows = 0;

  const ago = (hours: number) => new Date(NOON.getTime() - hours * HOUR);
  const addToken = (symbol: string, fields: Partial<Token> = {}) =>
    ds.getRepository(Token).insert({
      sale_address: `ct_${symbol}`,
      name: symbol,
      symbol,
      ...fields,
    });
  const addTrade = (
    tx_type: string,
    address: string,
    ae: string,
    hoursAgo = 1,
    symbol = 'WORD',
  ) =>
    ds.getRepository(Transaction).insert({
      tx_hash: `th_${++rows}`,
      sale_address: `ct_${symbol}`,
      tx_type,
      address,
      block_height: 1,
      amount: {},
      unit_price: {},
      buy_price: {},
      market_cap: {},
      amount_ae: ae,
      created_at: ago(hoursAgo),
    } as any);
  const addPost = (id: string, fields: Partial<Post> = {}, hoursAgo = 1) =>
    ds.getRepository(Post).insert({
      id,
      tx_hash: `th_${id}`,
      tx_args: [],
      sender_address: 'ak_ann',
      contract_address: 'ct_posts',
      type: 'post',
      content: id,
      total_comments: 0,
      token_mentions: [],
      created_at: ago(hoursAgo),
      ...fields,
    } as any);
  const addTip = (post: string, sender: string, amount: string, hoursAgo = 1) =>
    ds.getRepository(Tip).insert({
      tx_hash: `th_${++rows}`,
      type: 'post',
      amount,
      sender: { address: sender },
      receiver: { address: 'ak_ann' },
      post: { id: post },
      created_at: ago(hoursAgo),
    });

  const metrics = async (symbol = 'WORD') =>
    service.calculateTokenTrendingMetrics(
      await ds.getRepository(Token).findOneByOrFail({ symbol }),
    );
  /** Each signal's count, before it is capped. */
  const counted = async () => {
    const { trading_signals, social_signals } = await metrics();
    return Object.fromEntries(
      Object.entries({ ...trading_signals, ...social_signals }).map(
        ([signal, { raw }]) => [signal, raw],
      ),
    );
  };
  const scores = async () =>
    Object.fromEntries(
      (await ds.getRepository(Token).find({ order: { symbol: 'ASC' } })).map(
        ({ symbol, trending_score }) => [symbol, Number(trending_score)],
      ),
    );

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      entities: [...SOCIAL_ENTITIES, PostReadsDaily],
      migrations: [],
    });
    ds = db.dataSource;
    await ds.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    stopClock(NOON);
    await ds.query(
      'TRUNCATE accounts, posts, tips, token, transactions, post_reads_daily CASCADE',
    );
    await ds
      .getRepository(Account)
      .insert(['ak_ann', 'ak_bob', 'ak_cat'].map((address) => ({ address })));
    await addToken('WORD');
    queue = new FakeQueue();
    service = new TokensService(
      ds.getRepository(Token),
      {} as any,
      ds.getRepository(Transaction),
      ds.getRepository(Post),
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      queue as any,
      {} as any,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('counts the trades of the last 24 hours', async () => {
    await addTrade('buy', 'ak_ann', '1.5');
    await addTrade('buy', 'ak_ann', '2');
    await addTrade('sell', 'ak_bob', '4', 23.9);
    await addTrade('create_community', 'ak_cat', '8');
    await addTrade('buy', 'ak_dan', 'NaN');
    await addTrade('buy', 'ak_old', '100', 24.1);
    await addToken('OTHER');
    await addTrade('buy', 'ak_eve', '100', 1, 'OTHER');

    expect(await counted()).toMatchObject({
      active_wallets: 4,
      buy_count: 3,
      sell_count: 1,
      volume_ae: 15.5,
    });
  });

  it('counts posts that mention the token, with their whole threads', async () => {
    await addPost('stored', { token_mentions: ['WORD'] });
    // Indexed before mentions were stored.
    await addPost('written', { content: 'buy #word now' });
    await addPost('reply', { post_id: 'stored', sender_address: 'ak_bob' });
    await addPost('nested', { post_id: 'reply', sender_address: 'ak_cat' });
    await addPost('unrelated');
    await addPost('comment', {
      post_id: 'unrelated',
      token_mentions: ['WORD'],
    });

    expect(await counted()).toMatchObject({
      mention_posts: 2,
      mention_comments: 3,
      unique_authors: 3,
    });
  });

  it('leaves out hidden and old posts', async () => {
    const word = { token_mentions: ['WORD'] };
    await addPost('seen', word);
    await addPost('hidden', { ...word, is_hidden: true });
    await addPost('old', word, 24.1);
    await addPost('hidden_reply', { post_id: 'seen', is_hidden: true });
    await addPost('hidden_comment', {
      ...word,
      post_id: 'old',
      is_hidden: true,
    });

    expect(await counted()).toMatchObject({
      mention_posts: 1,
      mention_comments: 0,
    });
  });

  it('counts tips by others and reads of those posts', async () => {
    await addPost('post', { token_mentions: ['WORD'] }, 10);
    await addPost('unrelated');
    await addTip('post', 'ak_bob', '2.5', 9);
    await addTip('post', 'ak_cat', '', 9);
    await addTip('post', 'ak_bob', '100', 24.1);
    // By the author, later than anything else.
    await addTip('post', 'ak_ann', '100');
    await addTip('unrelated', 'ak_bob', '100');
    await ds.getRepository(PostReadsDaily).insert([
      { post_id: 'post', date: '2026-12-21', reads: 3 },
      { post_id: 'post', date: '2026-12-20', reads: 100 },
      { post_id: 'unrelated', date: '2026-12-21', reads: 100 },
    ]);

    expect(await counted()).toMatchObject({
      tips_count: 2,
      tips_amount_ae: 2.5,
      reads: 3,
    });
    expect((await metrics()).last_activity_at).toEqual(ago(9));
  });

  it('weighs the signals, each up to a cap', async () => {
    await addPost('post', { token_mentions: ['WORD'] }, 0);
    await addTrade('buy', 'ak_bob', String(CAPS.volumeAe * 10), 0);

    const { component_scores, trending_score, trading_signals } =
      await metrics();

    const share = (count: number, cap: number) =>
      Math.log1p(count) / Math.log1p(cap);
    const trading =
      TRADING_WEIGHTS.activeWallets * share(1, CAPS.activeWallets) +
      TRADING_WEIGHTS.buyCount * share(1, CAPS.buyCount) +
      TRADING_WEIGHTS.volumeAe;
    const social =
      SOCIAL_WEIGHTS.mentionPosts * share(1, CAPS.mentionPosts) +
      SOCIAL_WEIGHTS.uniqueAuthors * share(1, CAPS.uniqueAuthors);
    expect(trading_signals.volume_ae.normalized).toBe(1);
    expect(component_scores.trading).toBeCloseTo(trading, 6);
    expect(component_scores.social).toBeCloseTo(social, 6);
    expect(trending_score.result).toBeCloseTo(
      GROUP_WEIGHTS.trading * trading + GROUP_WEIGHTS.social * social,
      6,
    );
  });

  it.each([
    ['trade', 3, 10, 3],
    ['post', 10, 3, 3],
  ])(
    'fades with the time since the last %s',
    async (_latest, tradedAgo, postedAgo, age) => {
      await addTrade('buy', 'ak_bob', '1', tradedAgo);
      await addPost('post', { token_mentions: ['WORD'] }, postedAgo);

      const shown = await metrics();

      expect(shown.age_hours_since_last_activity).toBe(age);
      expect(shown.trending_score.result).toBeCloseTo(
        shown.trending_score.pre_decay /
          (1 + age / DECAY.biasHours) ** DECAY.gravity,
        5,
      );
    },
  );

  it('is zero for a token nobody traded or mentioned', async () => {
    expect((await metrics()).trending_score.result).toBe(0);
  });

  describe('a refresh by symbol', () => {
    it('stores the scores of listed tokens, whatever the case', async () => {
      await ds.getRepository(Token).update('ct_WORD', { symbol: 'Word' });
      await addToken('OTHER');
      await addToken('UNLISTED', { unlisted: true });
      for (const symbol of ['WORD', 'OTHER', 'UNLISTED']) {
        await addTrade('buy', 'ak_bob', '1', 1, symbol);
      }

      await service.updateTrendingScoresForSymbols([' word ', '', 'UNLISTED']);

      expect(await scores()).toEqual({
        Word: expect.any(Number),
        OTHER: 0,
        UNLISTED: 0,
      });
      const word = await ds
        .getRepository(Token)
        .findOneByOrFail({ sale_address: 'ct_WORD' });
      expect(Number(word.trending_score)).toBeGreaterThan(0);
      expect(word.trending_score_update_at).toEqual(NOON);
    });

    it('does nothing without a symbol of a token', async () => {
      await service.updateTrendingScoresForSymbols([]);
      await service.updateTrendingScoresForSymbols(['', 'NOPE']);

      expect(await scores()).toEqual({ WORD: 0 });
    });

    it('goes on after a token whose score cannot be stored', async () => {
      await addToken('OTHER');
      for (const symbol of ['WORD', 'OTHER']) {
        await addTrade('buy', 'ak_bob', '1', 1, symbol);
      }
      const allowWrites = await refuseWrites(
        ds,
        'token',
        'UPDATE',
        `NEW.symbol = 'OTHER'`,
      );
      try {
        await service.updateTrendingScoresForSymbols(['OTHER', 'WORD']);
      } finally {
        await allowWrites();
      }

      expect(await scores()).toEqual({ OTHER: 0, WORD: expect.any(Number) });
      expect((await scores()).WORD).toBeGreaterThan(0);
    });

    // Each score takes two queries that walk whole threads.
    it('works on eight tokens at a time', async () => {
      const tokens = Array.from({ length: 20 }, (_, id) => `T${id}`);
      for (const symbol of tokens) await addToken(symbol);
      const transactions = ds.getRepository(Transaction);
      const { query } = transactions;
      let running = 0;
      let most = 0;
      jest.spyOn(transactions, 'query').mockImplementation(async (...args) => {
        most = Math.max(most, ++running);
        const result = await query.apply(transactions, args as any);
        running--;
        return result;
      });

      await service.updateTrendingScoresForSymbols(tokens);

      expect(most).toBe(8);
    });
  });

  it('refuses to score a missing token', async () => {
    await expect(service.updateTokenTrendingScore(null)).rejects.toThrow(
      NotFoundException,
    );
  });

  // Saving a post must not wait for a score, nor score once per post.
  it('queues one refresh per symbol, five seconds later, with retries', async () => {
    await service.queueTrendingScoresForSymbols([' word ', 'WORD', '', null]);
    await service.queueTrendingScoresForSymbols(['Word', 'other']);

    expect(queue.waiting).toEqual([{ symbol: 'WORD' }, { symbol: 'OTHER' }]);
    for (const { options } of queue.jobs) {
      expect(options).toMatchObject({ delay: 5_000, attempts: 3 });
    }

    queue.failAll();
    await service.queueTrendingScoresForSymbols(['WORD']);
    expect(queue.waiting).toEqual([{ symbol: 'WORD' }]);
  });
});
