import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Account } from '@/account/entities/account.entity';
import { TRENDING_SCORE_CONFIG } from '@/configs/constants';
import { PostReadsDaily } from '@/social/entities/post-reads.entity';
import { Post } from '@/social/entities/post.entity';
import {
  createIsolatedDatabase,
  IsolatedDb,
  refuseWrites,
} from '@/test/harness/db';
import { SOCIAL_ENTITIES } from '@/test/harness/social-plugins';
import { Tip } from '@/tipping/entities/tip.entity';
import { Transaction } from '@/transactions/entities/transaction.entity';
import { Token } from '../entities/token.entity';
import { UpdateTrendingTokensService } from './update-trending-tokens.service';

const d = process.env.DB_HOST ? describe : describe.skip;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

d('UpdateTrendingTokensService (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let service: UpdateTrendingTokensService;
  let rescore: jest.Mock;

  const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);
  /** The symbols of each batch sent for a new score. */
  const rescored = () =>
    rescore.mock.calls.map(([tokens]) =>
      tokens.map((token: Token) => token.symbol),
    );

  const addTokens = (...tokens: Partial<Token>[]) =>
    ds.getRepository(Token).insert(
      tokens.map((token) => ({
        sale_address: `ct_${token.symbol}`,
        name: token.symbol,
        ...token,
      })) as any,
    );
  const addPost = (
    id: string,
    minutesAgo: number,
    fields: Partial<Post> = {},
  ) =>
    ds.getRepository(Post).insert({
      id,
      tx_hash: `th_${id}`,
      tx_args: [],
      sender_address: 'ak_author',
      contract_address: 'ct_posts',
      type: 'post',
      content: id,
      total_comments: 0,
      token_mentions: [],
      created_at: ago(minutesAgo),
      ...fields,
    } as any);
  const addTip = (postId: string, minutesAgo: number, sender = 'ak_fan') =>
    ds.getRepository(Tip).insert({
      tx_hash: `th_tip_${postId}`,
      type: `TIP_POST:${postId}`,
      amount: '1',
      sender: { address: sender },
      receiver: { address: 'ak_author' },
      post: { id: postId },
      created_at: ago(minutesAgo),
    });
  const addTrade = (symbol: string, minutesAgo: number) =>
    ds.getRepository(Transaction).insert({
      tx_hash: `th_trade_${symbol}`,
      sale_address: `ct_${symbol}`,
      tx_type: 'buy',
      address: 'ak_trader',
      block_height: 1,
      amount: {},
      unit_price: {},
      buy_price: {},
      market_cap: {},
      created_at: ago(minutesAgo),
    } as any);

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
    await ds.query(
      'TRUNCATE accounts, posts, tips, token, transactions, post_reads_daily CASCADE',
    );
    await ds
      .getRepository(Account)
      .insert([{ address: 'ak_author' }, { address: 'ak_fan' }]);
    rescore = jest.fn().mockResolvedValue(undefined);
    service = new UpdateTrendingTokensService(
      ds.getRepository(Token),
      ds.getRepository(Transaction),
      { updateMultipleTokensTrendingScores: rescore } as any,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('the active refresh', () => {
    const rescoredSymbols = async () => {
      await service.updateTrendingTokens();
      return rescored().flat().sort();
    };

    it('takes the tokens traded in the last two hours', async () => {
      await addTokens(
        { symbol: 'NOW' },
        { symbol: 'LATE' },
        { symbol: 'OLD' },
        { symbol: 'GONE', unlisted: true },
      );
      await addTrade('NOW', 1);
      await addTrade('LATE', 119);
      await addTrade('OLD', 121);
      await addTrade('GONE', 1);

      expect(await rescoredSymbols()).toEqual(['LATE', 'NOW']);
    });

    it('takes the tokens that posts and replied-to posts mention', async () => {
      await addTokens(
        ...['Posted', 'PARENT', 'HIDDEN', 'STALE'].map((symbol) => ({
          symbol,
        })),
        { symbol: 'GONE', unlisted: true },
      );
      // Mentions are matched whatever their case.
      await addPost('posted', 5, { token_mentions: ['pOSTED', 'GONE'] });
      await addPost('hidden', 5, {
        token_mentions: ['HIDDEN'],
        is_hidden: true,
      });
      await addPost('stale', 121, { token_mentions: ['STALE'] });
      await addPost('parent', 5000, { token_mentions: ['PARENT'] });
      await addPost('reply', 119, { post_id: 'parent' });

      expect(await rescoredSymbols()).toEqual(['PARENT', 'Posted']);
    });

    it('takes the tokens of tipped posts, unless the author tipped', async () => {
      await addTokens(
        ...['TIPPED', 'PARENT', 'SELF', 'ANSWERED', 'STALE'].map((symbol) => ({
          symbol,
        })),
      );
      await addPost('parent', 5000, { token_mentions: ['PARENT'] });
      await addPost('tipped', 5000, {
        token_mentions: ['TIPPED'],
        post_id: 'parent',
      });
      await addPost('answered', 5000, { token_mentions: ['ANSWERED'] });
      await addPost('self', 5000, {
        token_mentions: ['SELF'],
        post_id: 'answered',
      });
      await addPost('stale', 5000, { token_mentions: ['STALE'] });
      await addTip('tipped', 119);
      await addTip('self', 5, 'ak_author');
      await addTip('stale', 121);

      expect(await rescoredSymbols()).toEqual(['PARENT', 'TIPPED']);
    });

    it('takes at most one batch, the longest unscored first, then the newest', async () => {
      const count = TRENDING_SCORE_CONFIG.MAX_ACTIVE_BATCH + 2;
      const symbols = Array.from({ length: count }, (_, i) => `T${i}`);
      await addTokens(
        ...symbols.map((symbol, i) => ({
          symbol,
          // T0 and T1 were never scored; after them, the higher the older.
          trending_score_update_at: i < 2 ? null : ago(10 + i),
          created_at: ago(1000 - i),
        })),
      );
      await addPost('all', 5, { token_mentions: symbols });

      await service.updateTrendingTokens();

      const [batch] = rescored();
      expect(batch).toHaveLength(TRENDING_SCORE_CONFIG.MAX_ACTIVE_BATCH);
      expect(batch.slice(0, 4)).toEqual([
        'T1',
        'T0',
        `T${count - 1}`,
        `T${count - 2}`,
      ]);
    });

    it('does nothing when nothing happened', async () => {
      await addTokens({ symbol: 'QUIET' });

      await service.updateTrendingTokens();

      expect(rescore).not.toHaveBeenCalled();
    });
  });

  describe('the backfill', () => {
    it('takes the listed tokens without a score of the last half hour', async () => {
      await addTokens(
        { symbol: 'FRESH', trending_score_update_at: ago(29) },
        { symbol: 'STALE', trending_score_update_at: ago(31) },
        { symbol: 'STALEST', trending_score_update_at: ago(DAY / MINUTE) },
        { symbol: 'NEVER' },
        { symbol: 'GONE', unlisted: true },
      );

      await service.fixOldTrendingTokens();

      expect(rescored()).toEqual([['NEVER', 'STALEST', 'STALE']]);
    });

    it('takes at most one batch', async () => {
      await addTokens(
        ...Array.from(
          { length: TRENDING_SCORE_CONFIG.MAX_STALE_BATCH + 1 },
          (_, i) => ({ symbol: `T${i}` }),
        ),
      );

      await service.fixOldTrendingTokens();

      expect(rescored()[0]).toHaveLength(TRENDING_SCORE_CONFIG.MAX_STALE_BATCH);
    });
  });

  describe('overlapping runs', () => {
    beforeEach(async () => {
      await addTokens({ symbol: 'ALPHA' });
      await addTrade('ALPHA', 1);
    });

    const both = [
      ['the active refresh', 'updateTrendingTokens'],
      ['the backfill', 'fixOldTrendingTokens'],
    ] as const;

    it.each(both)('are skipped while %s works', async (_label, task) => {
      let finish: () => void;
      const started = new Promise<void>((resolve) => {
        rescore.mockImplementationOnce(() => {
          resolve();
          return new Promise<void>((done) => (finish = done));
        });
      });
      const running = service[task]();
      await started;

      await service.updateTrendingTokens();
      await service.fixOldTrendingTokens();
      expect(rescore).toHaveBeenCalledTimes(1);

      finish();
      await running;
      await service.updateTrendingTokens();
      expect(rescore).toHaveBeenCalledTimes(2);
    });

    it.each(both)('go on after %s failed', async (_label, task) => {
      rescore.mockRejectedValueOnce(new Error('scoring failed'));
      await expect(service[task]()).rejects.toThrow('scoring failed');

      await service[task]();

      expect(rescore).toHaveBeenCalledTimes(2);
    });
  });

  describe('at startup', () => {
    it('resets broken scores, then refreshes active and stale tokens', async () => {
      await addTokens(
        { symbol: 'ACTIVE', trending_score: 'NaN' as any },
        { symbol: 'STALE', trending_score: 5 as any },
      );
      await addTrade('ACTIVE', 1);

      await service.onModuleInit();

      const scores = await ds.query(
        'SELECT symbol, trending_score::float AS score FROM token ORDER BY symbol',
      );
      expect(scores).toEqual([
        { symbol: 'ACTIVE', score: 0 },
        { symbol: 'STALE', score: 5 },
      ]);
      expect(rescored()).toEqual([
        ['ACTIVE'],
        expect.arrayContaining(['ACTIVE', 'STALE']),
      ]);
    });

    it('goes on when every step fails', async () => {
      await addTokens({ symbol: 'ACTIVE', trending_score: 'NaN' as any });
      await addTrade('ACTIVE', 1);
      rescore.mockRejectedValue(new Error('scoring failed'));
      const restore = await refuseWrites(ds, 'token', 'UPDATE');
      try {
        await expect(service.onModuleInit()).resolves.toBeUndefined();
      } finally {
        await restore();
      }

      expect(rescore).toHaveBeenCalledTimes(2);
    });
  });
});
