import 'dotenv/config';
import {
  buildTxHash,
  decode,
  encode,
  Encoding,
  formatAmount,
  AE_AMOUNT_FORMATS,
  TxTimedOutError,
} from '@aeternity/aepp-sdk';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Account } from '@/account/entities/account.entity';
import { ACTIVE_NETWORK } from '@/configs/network';
import { stopClock } from '@/test/harness/clock';
import {
  createIsolatedDatabase,
  IsolatedDb,
  refuseWrites,
} from '@/test/harness/db';
import { createFakeXApi, FakeXPost } from '@/test/harness/fake-x-api';
import { ProfileXPostRewardLedger } from '../entities/profile-x-post-reward-ledger.entity';
import { ProfileXPostingReward } from '../entities/profile-x-posting-reward.entity';
import { ProfileXStreakBonusReward } from '../entities/profile-x-streak-bonus-reward.entity';
import { ProfileXVerificationAttempt } from '../entities/profile-x-verification-attempt.entity';
import { ProfileSpendQueueService } from './profile-spend-queue.service';
import { ProfileXApiClientService } from './profile-x-api-client.service';
import { ProfileXPostingRewardService } from './profile-x-posting-reward.service';
import { ProfileXVerificationAttemptService } from './profile-x-verification-attempt.service';

const CONFIG = {
  PROFILE_X_POSTING_REWARD_ENABLED: true,
  PROFILE_X_POSTING_REWARD_ENABLE_POST_FETCH: true,
  PROFILE_X_POSTING_REWARD_FETCH_TIMEOUT_MS: 5000,
  PROFILE_X_POSTING_REWARD_KEYWORDS: ['superhero.com', 'superhero_chain'],
  PROFILE_X_POSTING_REWARD_RETRY_BASE_SECONDS: 30,
  PROFILE_X_POSTING_REWARD_RETRY_MAX_SECONDS: 100,
  PROFILE_X_REFERRAL_LINK_BASE_URL: 'https://superhero.com',
  PROFILE_X_REWARD_DAILY_CAP_HOURS: 24,
  PROFILE_X_REWARD_MIN_FOLLOWERS: 100,
  PROFILE_X_FOLLOWER_TIERS: [
    { index: 0, minFollowers: 100, amountAe: '10' },
    { index: 1, minFollowers: 10_000, amountAe: '20' },
  ],
  PROFILE_X_ONBOARDING_REWARD_ENABLED: true,
  PROFILE_X_ONBOARDING_THRESHOLD: 1,
  PROFILE_X_ONBOARDING_REWARD_AMOUNT_AE: '5',
  PROFILE_X_ONBOARDING_REWARD_PRIVATE_KEY: '01'.repeat(32),
  PROFILE_X_PERPOST_REWARD_ENABLED: true,
  PROFILE_X_PERPOST_REWARD_PRIVATE_KEY: '02'.repeat(32),
  PROFILE_X_REWARD_STREAK_BONUS_ENABLED: true,
  PROFILE_X_REWARD_STREAK_BONUS_AMOUNT_AE: '50',
  PROFILE_X_REWARD_STREAK_BONUS_PRIVATE_KEY: '03'.repeat(32),
  PROFILE_X_REWARD_STREAK_LENGTH: 3,
};

// A mutable copy: the service reads each value when it needs it.
jest.mock('../profile.constants', () => ({
  ...jest.requireActual('../profile.constants'),
}));
jest.mock('@/configs/social', () => ({
  ...jest.requireActual('@/configs/social'),
  X_API_KEY: 'key',
  X_API_KEY_SECRET: 'secret',
}));

const configure = (values: Partial<typeof CONFIG>) =>
  Object.assign(jest.requireMock('../profile.constants'), values);

const d = process.env.DB_HOST ? describe : describe.skip;

const ANN = 'ak_2EZDUTjrzPUikzNereYcBHMYHXaLTn9F6SJJhw6kDEiP4F4Amo';
const BOB = 'ak_2a1j2Mk9YSmC1gioUq4PWRm3bsv887MbuRVwyv4KaUGoR1eiKi';
const SECOND = 1000;
const HOUR = 3600 * SECOND;
const NOON = new Date('2026-12-14T12:00:00Z');

d('ProfileXPostingRewardService (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let service: ProfileXPostingRewardService;
  let x: ReturnType<typeof createFakeXApi>;
  /** Payouts that reached the chain, e.g. `welcome: 5`. */
  let sent: string[];
  /** The addresses paid and the wallets that paid them. */
  let transfers: { to: string; from: string }[];
  /** Transactions the middleware has seen. */
  let onChain: Set<string>;
  /** Decides what a payout's caller sees; `send` puts it on the chain. */
  let spend: (send: () => string) => Promise<{ hash: string }>;
  let spends: number;

  const newService = () =>
    new ProfileXPostingRewardService(
      ds.getRepository(ProfileXPostingReward),
      ds.getRepository(Account),
      ds,
      {
        sdk: {
          spend: (aettos: string, to: string, { payload, onAccount }: any) => {
            const what = Buffer.from(decode(payload))
              .toString()
              .replace('Superhero X reward: ', '');
            const ae = formatAmount(aettos, {
              targetDenomination: AE_AMOUNT_FORMATS.AE,
            });
            spends++;
            return spend(() => {
              sent.push(`${what}: ${ae}`);
              transfers.push({ to, from: onAccount.address });
              return `th_${sent.length}`;
            });
          },
        },
      } as any,
      new ProfileSpendQueueService(ds),
      new ProfileXApiClientService(),
      ds.getRepository(ProfileXPostRewardLedger),
      ds.getRepository(ProfileXStreakBonusReward),
      new ProfileXVerificationAttemptService(
        ds.getRepository(ProfileXVerificationAttempt),
      ),
    );

  const succeed = async (send: () => string) => {
    const hash = send();
    onChain.add(hash);
    return { hash };
  };
  const wait = (ms: number) => jest.setSystemTime(Date.now() + ms);
  const nextDay = () => wait(24 * HOUR);
  const micro = (date: Date) => String(date.getTime() * 1000);

  /** Sets the account's X link, as the indexer does for a link transaction. */
  const link = async (address: string, username: string, at = new Date()) => {
    await setLink(address, username);
    await service.upsertVerifiedCandidate(address, username, micro(at));
  };
  const setLink = (address: string, username?: string) =>
    ds
      .getRepository(Account)
      .upsert({ address, links: username ? { x: username } : {} }, ['address']);
  const post = (text: string, fields: Partial<FakeXPost> = {}) =>
    x.posts.push({
      id: String(1000 + x.posts.length),
      by: '100',
      at: new Date(),
      text,
      ...fields,
    });
  const status = (address = ANN) => service.getRewardStatus(address);
  /** Posts the address's referral link. */
  const refer = async (fields: Partial<FakeXPost> = {}, address = ANN) =>
    post('join me', { url: (await status(address)).referral_link, ...fields });
  const check = (address = ANN) => service.requestManualRecheck(address);
  const visit = (address = ANN) => service.refreshInBackgroundIfDue(address);
  const attempts = async () =>
    (
      await ds
        .getRepository(ProfileXVerificationAttempt)
        .find({ order: { id: 'ASC' } })
    ).map(({ source, outcome, error_code }) =>
      [source, outcome, error_code].filter(Boolean).join(' '),
    );

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      entities: [
        Account,
        ProfileXPostingReward,
        ProfileXPostRewardLedger,
        ProfileXStreakBonusReward,
        ProfileXVerificationAttempt,
      ],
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
    configure(CONFIG);
    await ds.query(
      `TRUNCATE accounts, profile_x_posting_rewards,
         profile_x_post_reward_ledger, profile_x_streak_bonus_rewards,
         profile_x_verification_attempts`,
    );
    sent = [];
    transfers = [];
    onChain = new Set();
    spend = succeed;
    spends = 0;
    x = createFakeXApi((url) => {
      const hash = url.href.replace(
        `${ACTIVE_NETWORK.middlewareUrl}/v3/transactions/`,
        '',
      );
      return new Response('{"hash":"seen"}', {
        status: onChain.has(hash) ? 200 : 404,
      });
    });
    x.users = [
      { id: '100', username: 'ann', followers: 500 },
      { id: '200', username: 'bob', followers: 500 },
      { id: '300', username: 'cat', followers: 500 },
    ];
    jest.spyOn(global, 'fetch').mockImplementation(x.fetch as any);
    service = newService();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('linking X', () => {
    it('gives the address one referral link and asks X for nothing', async () => {
      await link(ANN, '@Ann');

      const { referral_link, ...shown } = await status();
      expect(referral_link).toMatch(
        /^https:\/\/superhero\.com\?ref=[a-z0-9]{12}$/,
      );
      expect(shown).toMatchObject({
        status: 'pending',
        x_username: 'ann',
        onboarding_status: 'not_started',
        remaining_to_goal: 1,
        next_check_allowed_at: null,
      });
      await link(ANN, 'ann');
      expect(await service.getOrCreateReferralLink(ANN)).toEqual({
        code: referral_link.slice(-12),
        link: referral_link,
      });
      expect(x.reads).toEqual([]);
    });

    it('draws another code when one is taken', async () => {
      await ds
        .getRepository(ProfileXPostingReward)
        .insert({ address: BOB, referral_code: 'aaaaaaaaaaaa' });
      jest
        .spyOn(jest.requireActual('crypto'), 'randomBytes')
        .mockImplementationOnce(() => Buffer.alloc(12))
        .mockImplementationOnce(() => Buffer.alloc(12, 1));

      await link(ANN, 'ann');

      expect((await status()).referral_code).toBe('bbbbbbbbbbbb');
    });

    it('is needed for a referral link and a check', async () => {
      await setLink(ANN);

      for (const request of [service.getOrCreateReferralLink(ANN), check()]) {
        await expect(request).rejects.toThrow('X profile is not linked');
      }
      await expect(check('ct_nope')).rejects.toThrow('Invalid address');
      expect((await status()).status).toBe('not_started');
    });

    it('ignores a name or address that cannot be one', async () => {
      await service.upsertVerifiedCandidate(ANN, ' @ ');
      await service.upsertVerifiedCandidate('ct_nope', 'ann');

      expect(await ds.getRepository(ProfileXPostingReward).count()).toBe(0);
    });

    it('takes each link transaction once', async () => {
      await setLink(ANN, 'bob');
      const indexed = (username: string, hash: string) =>
        service.upsertVerifiedCandidateFromTx(
          ANN,
          username,
          micro(new Date()),
          hash,
        );

      await indexed('ann', 'th_first');
      await indexed('bob', 'th_second');
      await indexed('ann', 'th_first');

      expect((await status()).x_username).toBe('bob');
    });

    it('counts posts from the first link on, though it is indexed again later', async () => {
      const linked = new Date();
      post('superhero.com before the link', { at: new Date(+linked - 1) });
      post('superhero.com after it', { at: linked });
      wait(HOUR);
      await link(ANN, 'ann');
      await link(ANN, 'ann', linked);
      await link(ANN, 'ann');

      expect((await check()).qualified_posts_count).toBe(1);
    });
  });

  describe('a check', () => {
    beforeEach(() => link(ANN, 'ann'));

    it.each<[string, Partial<FakeXPost>]>([
      ['names the site', { text: 'gm SuperHero.com' }],
      ['mentions the account', { text: 'hi @superhero_chain' }],
      ['links to the site', { text: 'gm', url: 'https://superhero.com/a' }],
    ])('pays the welcome reward for a post that %s', async (_case, fields) => {
      post('', fields);

      expect(await check()).toMatchObject({
        status: 'paid',
        onboarding_status: 'paid',
        qualified_posts_count: 1,
        remaining_to_goal: 0,
        tx_hash: 'th_1',
        error: null,
      });
      expect(sent).toEqual(['welcome: 5']);
      expect(await attempts()).toEqual(['manual_recheck succeeded']);
    });

    it('pays nothing for other posts, replies and reposts', async () => {
      post('gm');
      post('superhero.com', { kind: 'replies' });
      post('superhero.com', { kind: 'retweets' });
      const { referral_code } = await status();
      post('ref', { url: `https://evil.example?ref=${referral_code}` });

      expect(await check()).toMatchObject({
        onboarding_status: 'not_started',
        qualified_posts_count: 0,
      });
      expect(sent).toEqual([]);
    });

    it('pays for a referral post as well, from a wallet per program', async () => {
      await refer();

      expect(await check()).toMatchObject({
        onboarding_status: 'paid',
        per_post_total_paid_count: 1,
        per_post_total_paid_aettos: `10${'0'.repeat(18)}`,
        current_streak_days: 1,
        tier_amount_ae: '10',
      });
      expect(sent).toEqual(['welcome: 5', 'post: 10']);
      expect(transfers.map(({ to }) => to)).toEqual([ANN, ANN]);
      expect(new Set(transfers.map(({ from }) => from)).size).toBe(2);
    });

    it('pays for one referral post per UTC day', async () => {
      await refer({ at: new Date('2026-12-14T23:58:00Z') });
      await refer({ at: new Date('2026-12-14T23:59:00Z') });
      await refer({ at: new Date('2026-12-15T00:00:00Z') });

      await check();

      expect(sent).toEqual(['welcome: 5', 'post: 10', 'post: 10']);
    });

    it.each([
      [100, ['welcome: 5', 'post: 10']],
      [10_000, ['welcome: 5', 'post: 20']],
    ])('pays %s followers their tier', async (followers, payouts) => {
      x.users[0].followers = followers;
      await refer();

      await check();

      expect(sent).toEqual(payouts);
    });

    it.each([
      [
        99,
        'Your X account needs at least 100 followers to earn posting rewards.',
      ],
      [undefined, 'Your X follower count could not be read. Try again later.'],
    ])('reads no posts of %s followers', async (followers, error) => {
      x.users[0].followers = followers;
      await refer();

      expect(await check()).toMatchObject({ error });
      expect(x.reads).toEqual(['by/username/ann']);
      expect(sent).toEqual([]);
    });

    it('pays for no referral post that X gives no date for', async () => {
      await refer({ at: undefined });

      await check();

      expect(sent).toEqual(['welcome: 5']);
    });

    it('counts each post once, whatever the length of its id', async () => {
      post('superhero.com', { id: '999' });
      post('superhero.com', { id: '1000' });
      await check();
      nextDay();
      post('superhero.com', { id: '1001' });

      expect((await check()).qualified_posts_count).toBe(3);
      expect(sent).toEqual(['welcome: 5']);
    });

    it('reads 2000 posts at most and goes on after them', async () => {
      // A payout would clear the notice.
      configure({ PROFILE_X_ONBOARDING_REWARD_ENABLED: false });
      for (let i = 0; i < 2001; i++) post('superhero.com');

      expect(await check()).toMatchObject({
        qualified_posts_count: 2000,
        error: expect.stringContaining('scan limit'),
      });
      nextDay();
      expect(await check()).toMatchObject({ qualified_posts_count: 2000 });
      expect(await attempts()).toEqual([
        'manual_recheck succeeded',
        'manual_recheck succeeded',
      ]);
    });

    it('is possible once in 24 hours', async () => {
      await check();
      x.reads = [];
      wait(24 * HOUR - 1);

      await expect(check()).rejects.toMatchObject({
        status: 429,
        response: { nextAllowedAt: '2026-12-15T12:00:00.000Z' },
      });
      expect(x.reads).toEqual([]);

      wait(1);
      await check();
      expect(x.reads).not.toEqual([]);
      expect(await attempts()).toEqual([
        'manual_recheck succeeded',
        'manual_recheck failed rate_limited',
        'manual_recheck succeeded',
      ]);
    });

    it('is made by one of several servers asked at once', async () => {
      const servers = [service, newService(), newService()];

      const results = await Promise.allSettled(
        servers.map((server) => server.requestManualRecheck(ANN)),
      );

      expect(results.map(({ status }) => status).sort()).toEqual([
        'fulfilled',
        'rejected',
        'rejected',
      ]);
      expect(x.reads).toEqual(['by/username/ann', '100/tweets']);
    });

    it('that X fails counts as the one of the day', async () => {
      x.postsFail = 503;
      await refer();

      expect(await check()).toMatchObject({
        qualified_posts_count: 0,
        error: 'X posts could not be checked right now. Try again later.',
      });
      await expect(check()).rejects.toMatchObject({ status: 429 });
      expect((await attempts())[0]).toBe(
        'manual_recheck failed x_posts_fetch_failed',
      );

      x.postsFail = 0;
      nextDay();
      await check();
      expect(sent).toEqual(['welcome: 5', 'post: 10']);
    });

    it('that we fail leaves nothing behind and can be repeated', async () => {
      await check();
      const dayOne = (await status()).next_check_allowed_at;
      for (const id of ['2001', '2002', '2003']) {
        nextDay();
        await refer({ id });
      }
      const restore = await refuseWrites(
        ds,
        'profile_x_post_reward_ledger',
        'INSERT',
        `NEW.tweet_id = '2002'`,
      );

      await expect(check()).rejects.toMatchObject({ status: 503 });
      await restore();

      expect(await status()).toMatchObject({
        qualified_posts_count: 0,
        streak_bonus_status: 'not_started',
        next_check_allowed_at: dayOne,
      });
      expect(await ds.getRepository(ProfileXPostRewardLedger).count()).toBe(0);
      expect((await attempts())[1]).toBe(
        'manual_recheck failed recheck_failed',
      );

      expect((await check()).qualified_posts_count).toBe(3);
      expect(sent).toEqual([
        'welcome: 5',
        ...Array(3).fill('post: 10'),
        '3-day streak: 50',
      ]);
    });

    it.each<[string, Partial<typeof CONFIG>]>([
      ['there are no keywords', { PROFILE_X_POSTING_REWARD_KEYWORDS: [] }],
      [
        'reading posts is turned off',
        { PROFILE_X_POSTING_REWARD_ENABLE_POST_FETCH: false },
      ],
    ])('asks X for nothing while %s', async (_case, config) => {
      configure(config);

      expect((await check()).error).toMatch('temporarily unavailable');
      expect(x.reads).toEqual([]);
    });
  });

  describe('the X account', () => {
    beforeEach(() => link(ANN, 'ann'));

    it('that does not exist is looked up five times, until it is linked again', async () => {
      x.users = [];
      for (let day = 0; day < 5; day++) {
        expect((await check()).error).toMatch('could not be resolved.');
        nextDay();
      }

      expect((await check()).error).toMatch('could not be resolved repeatedly');
      expect(x.reads).toHaveLength(5);

      nextDay();
      await link(ANN, 'ann');
      await check();
      expect(x.reads).toHaveLength(6);
    });

    it('is not held responsible for an outage of X', async () => {
      x.usersFail = 503;
      for (let day = 0; day < 6; day++) {
        expect((await check()).error).toMatch('X could not be reached');
        nextDay();
      }
      x.usersFail = 0;
      post('superhero.com');

      await check();

      expect(sent).toEqual(['welcome: 5']);
    });

    it('stays paid when it is linked again', async () => {
      post('superhero.com');
      await check();

      await link(ANN, 'ann');

      expect((await status()).status).toBe('paid');
      await visit();
      expect(sent).toEqual(['welcome: 5']);
    });

    it('may be renamed', async () => {
      await refer();
      await check();
      x.users[0].username = 'anna';

      for (let day = 0; day < 2; day++) {
        nextDay();
        await refer();
        await check();
      }

      expect(sent).toEqual([
        'welcome: 5',
        ...Array(3).fill('post: 10'),
        '3-day streak: 50',
      ]);
      expect(await status()).toMatchObject({
        x_username: 'ann',
        x_user_id: '100',
      });
    });

    it('keeps its streak when it is linked again by a new name', async () => {
      await refer();
      await check();
      nextDay();
      await refer();
      await check();
      x.users[0].username = 'anna';
      // Its posts can't be counted again to find the streak.
      x.posts.shift();
      nextDay();

      await link(ANN, 'anna');
      expect((await status()).current_streak_days).toBe(0);
      await refer({ id: '2000' });

      expect((await check()).qualified_posts_count).toBe(3);
      expect(sent).toEqual([
        'welcome: 5',
        ...Array(3).fill('post: 10'),
        '3-day streak: 50',
      ]);
    });

    it('that takes the old name of another one can earn too', async () => {
      post('superhero.com');
      await check();
      x.users[0].username = 'anna';
      nextDay();
      await check();
      x.users.push({ id: '400', username: 'ann', followers: 500 });
      await link(BOB, 'ann');
      post('superhero.com', { by: '400' });

      await check(BOB);

      expect(transfers.map(({ to }) => to)).toEqual([ANN, BOB]);
    });

    it('is found by name when its id is gone, but not when X is down', async () => {
      await check();
      nextDay();
      x.reads = [];
      x.usersFail = 503;
      await check();
      expect(x.reads).toEqual(['100']);

      nextDay();
      x.reads = [];
      x.usersFail = 0;
      x.users[0].id = '101';
      await check();
      expect(x.reads).toEqual(['100', 'by/username/ann', '101/tweets']);
    });

    it('can be swapped before it earned, and the new one starts from zero', async () => {
      configure({ PROFILE_X_ONBOARDING_THRESHOLD: 3 });
      post('superhero.com', { id: '5000' });
      post('superhero.com', { id: '5001' });
      expect((await check()).remaining_to_goal).toBe(1);
      nextDay();

      await link(ANN, 'bob');
      post('superhero.com', { id: '4000', by: '200' });

      expect(await check()).toMatchObject({
        x_user_id: '200',
        qualified_posts_count: 1,
      });
      expect(sent).toEqual([]);
    });

    it('cannot be swapped after it earned', async () => {
      await refer();
      await check();
      nextDay();
      x.reads = [];
      await link(ANN, 'bob');
      expect((await status()).current_streak_days).toBe(0);
      await refer({ by: '200' });

      await check();

      expect(x.reads).toEqual(['by/username/bob']);
      expect(sent).toEqual(['welcome: 5', 'post: 10']);
      expect((await attempts())[1]).toBe(
        'manual_recheck failed x_identity_already_rewarded',
      );
    });

    it.each<[string, () => Promise<unknown>]>([
      ['not checked', async () => undefined],
      ['checked', () => check()],
    ])(
      'that an address linked after it earned, and %s, is free for its owner',
      async (_case, checkAgain) => {
        post('superhero.com');
        await check();
        nextDay();
        await link(ANN, 'bob');
        await checkAgain();

        await link(BOB, 'bob');
        post('superhero.com', { by: '200' });
        await check(BOB);

        expect(transfers.map(({ to }) => to)).toEqual([ANN, BOB]);
      },
    );

    it('of someone else does not stop an address that links it from earning with its own', async () => {
      await link(BOB, 'bob');
      await check(BOB);
      await refer();
      await check();
      nextDay();

      await link(ANN, 'bob');
      expect((await check()).status).toBe('paid');
      nextDay();
      await link(ANN, 'ann');
      await refer();
      await check();

      expect(sent).toEqual(['welcome: 5', 'post: 10', 'post: 10']);
    });

    it('that an address uses earns nothing for another one', async () => {
      await check();
      x.reads = [];
      await link(BOB, 'ann');
      await refer({}, BOB);

      const refused = {
        status: 'failed',
        error: 'This X account is already being used for another reward.',
      };
      expect(await check(BOB)).toMatchObject(refused);
      expect((await attempts()).at(-1)).toBe(
        'manual_recheck failed x_identity_already_rewarded',
      );
      expect(x.reads).toEqual(['by/username/ann']);
      expect(sent).toEqual([]);

      nextDay();
      expect(await check(BOB)).toMatchObject(refused);
      expect(x.reads).toEqual(['by/username/ann']);
      // The admin dashboard reads the column.
      expect(
        await ds
          .getRepository(ProfileXPostingReward)
          .findOneBy({ address: BOB }),
      ).toMatchObject({ error: 'x_identity_already_rewarded' });
    });

    it.each<[string, () => Promise<unknown>]>([
      ['a link transaction', () => link(BOB, 'cat')],
      [
        'opening the page with another one linked',
        async () => {
          await setLink(BOB, 'cat');
          await visit(BOB);
        },
      ],
    ])('that was refused can be swapped by %s', async (_case, swap) => {
      await check();
      await link(BOB, 'ann');
      await check(BOB);

      await swap();

      expect(await status(BOB)).toMatchObject({
        status: 'pending',
        error: null,
      });
      nextDay();
      await refer({ by: '300' }, BOB);
      await check(BOB);
      expect(transfers.map(({ to }) => to)).toEqual([BOB, BOB]);
    });

    it('that is swapped after a block does not pay an address again', async () => {
      post('superhero.com');
      await check();
      // Earlier versions blocked addresses that had already been paid.
      await ds
        .getRepository(ProfileXPostingReward)
        .update(ANN, { status: 'blocked_x_identity_conflict' });

      for (const username of ['cat', 'ann']) {
        nextDay();
        await link(ANN, username);
        post('superhero.com');
        await check();
      }

      expect((await status()).status).toBe('paid');
      expect(sent).toEqual(['welcome: 5']);
    });

    it('that two addresses check at once is given to one of them', async () => {
      await link(BOB, 'ann');
      post('superhero.com');

      const checked = await Promise.all([check(ANN), check(BOB)]);

      expect(checked.map(({ status }) => status).sort()).toEqual([
        'failed',
        'paid',
      ]);
      expect(checked.find(({ status }) => status === 'failed').error).toMatch(
        'already being used',
      );
      expect(sent).toEqual(['welcome: 5']);
    });

    it.each([1, 2, 3, 4, 5])(
      'that another address checks in the middle of a check, after its read %i, is given to one of them',
      async (read) => {
        await link(BOB, 'ann');
        post('superhero.com');
        const rewards = ds.getRepository(ProfileXPostingReward);
        const findOne = rewards.findOne.bind(rewards);
        const checked: { status: string; error: string | null }[] = [];
        let reads = 0;
        jest.spyOn(rewards, 'findOne').mockImplementation(async (options) => {
          const found = await findOne(options);
          if (++reads === read) checked.push(await check(ANN));
          return found;
        });

        checked.push(await check(BOB));

        expect(checked).toEqual([
          expect.objectContaining({ status: 'paid' }),
          expect.objectContaining({
            status: 'failed',
            error: 'This X account is already being used for another reward.',
          }),
        ]);
        expect(sent).toEqual(['welcome: 5']);
      },
    );

    it('that earned for an address earns nothing for another one later', async () => {
      await refer();
      await check();
      await link(ANN, 'bob');
      x.reads = [];
      await link(BOB, 'ann');
      await refer({}, BOB);

      expect((await check(BOB)).error).toBe(
        'This X account is already being used for another reward.',
      );
      expect(x.reads).toEqual(['by/username/ann']);

      nextDay();
      await link(BOB, 'cat');
      await refer({ by: '300' }, BOB);
      await check(BOB);
      expect(transfers.map(({ to }) => to)).toEqual([ANN, ANN, BOB, BOB]);
    });

    it('that another address was refused still earns for its own one', async () => {
      await refer();
      await check();
      await link(ANN, 'bob');
      await link(BOB, 'ann');
      expect((await check(BOB)).error).toMatch('already being used');
      nextDay();

      await link(ANN, 'ann');
      await refer();
      await check();

      expect(sent).toEqual(['welcome: 5', 'post: 10', 'post: 10']);
    });

    it('that earned for an address blocked since earns nothing for another one', async () => {
      await refer();
      await check();
      // Earlier versions blocked addresses that had already earned.
      await ds.getRepository(ProfileXPostingReward).update(ANN, {
        status: 'blocked_x_identity_conflict',
        x_user_id: null,
      });
      await link(BOB, 'ann');
      await refer({}, BOB);

      expect((await check(BOB)).error).toMatch('already being used');
      expect(transfers.map(({ to }) => to)).toEqual([ANN, ANN]);
    });

    it('is not taken by an address that only linked its name', async () => {
      await link(BOB, 'ann');
      post('superhero.com');

      await check(BOB);

      expect(transfers).toMatchObject([{ to: BOB }]);
    });
  });

  describe('the streak', () => {
    const dayWithPost = async () => {
      await refer();
      await check();
      nextDay();
    };
    const bonuses = () => sent.filter((what) => what.includes('streak'));

    beforeEach(() => link(ANN, 'ann'));

    it('is paid every three days in a row', async () => {
      for (let day = 0; day < 5; day++) await dayWithPost();
      expect(bonuses()).toEqual(['3-day streak: 50']);
      expect(await status()).toMatchObject({
        current_streak_days: 2,
        streak_bonus_status: 'paid',
        streak_bonus_paid_count: 1,
        streak_bonus_total_paid_aettos: `50${'0'.repeat(18)}`,
      });

      await dayWithPost();

      expect(bonuses()).toHaveLength(2);
      expect((await status()).streak_bonus_paid_count).toBe(2);
    });

    it('goes by UTC days and starts over after an empty one', async () => {
      for (const at of [
        '2026-12-14T12:00:00Z',
        '2026-12-15T00:10:00Z',
        '2026-12-15T23:50:00Z',
        '2026-12-17T00:00:00Z',
      ]) {
        await refer({ at: new Date(at) });
      }

      expect((await check()).current_streak_days).toBe(1);
      expect(bonuses()).toEqual([]);
    });

    it('is not paid again after another X account was linked meanwhile', async () => {
      for (let day = 0; day < 3; day++) await dayWithPost();

      await link(ANN, 'bob');
      await link(ANN, 'ann');
      // Counted anew, the three days would now end a day later.
      x.posts.shift();
      await refer({ id: '2000' });
      await check();

      expect(sent.at(-1)).toBe('post: 10');
      expect(bonuses()).toHaveLength(1);
    });

    it('is shown as over once a check found a day without a post', async () => {
      await dayWithPost();
      const streak = async () => (await status()).current_streak_days;

      // The 15th: its post may still come.
      await check();
      expect(await streak()).toBe(1);
      nextDay();
      // The 16th: the 15th is over, but its posts could not be read.
      x.postsFail = 503;
      await check();
      expect(await streak()).toBe(1);
      nextDay();
      x.postsFail = 0;
      await check();
      expect(await streak()).toBe(0);
    });
  });

  // What each program owes after `earn`, and where the status shows it.
  describe.each<
    [
      string,
      string,
      () => Promise<unknown>,
      (shown: Awaited<ReturnType<typeof status>>) => boolean,
    ]
  >([
    [
      'welcome',
      'welcome: 5',
      async () => post('superhero.com'),
      (shown) => shown.onboarding_status === 'paid',
    ],
    [
      'post',
      'post: 10',
      async () => {
        configure({ PROFILE_X_ONBOARDING_REWARD_ENABLED: false });
        await refer();
      },
      (shown) => shown.per_post_total_paid_count === 1,
    ],
    [
      'streak',
      '3-day streak: 50',
      async () => {
        configure({
          PROFILE_X_ONBOARDING_REWARD_ENABLED: false,
          PROFILE_X_PERPOST_REWARD_ENABLED: false,
        });
        for (const day of [14, 15, 16]) {
          await refer({ at: new Date(`2026-12-${day}T12:00:00Z`) });
        }
      },
      (shown) => shown.streak_bonus_status === 'paid',
    ],
  ])('the %s payout', (_program, payout, earn, isPaid) => {
    const table =
      {
        'welcome: 5': 'profile_x_posting_rewards',
        'post: 10': 'profile_x_post_reward_ledger',
      }[payout] ?? 'profile_x_streak_bonus_rewards';

    beforeEach(async () => {
      await link(ANN, 'ann');
      await earn();
    });

    it('that fails is tried again after a growing wait', async () => {
      spend = async () => {
        throw new Error('nonce is used');
      };
      await visit();
      expect(isPaid(await status())).toBe(false);

      // Doubles from 30 seconds up to the 100 allowed.
      let tries = 1;
      for (const seconds of [30, 60, 100, 100]) {
        wait(seconds * SECOND - 1);
        await visit();
        expect(spends).toBe(tries);
        wait(1);
        await visit();
        expect(spends).toBe(++tries);
      }
      spend = succeed;
      wait(100 * SECOND);
      await visit();

      expect(sent).toEqual([payout]);
      expect(isPaid(await status())).toBe(true);
    });

    it('that fails is not sent early by a check', async () => {
      spend = async () => {
        throw new Error('nonce is used');
      };
      await visit();
      wait(24 * HOUR - SECOND);
      await visit();
      expect(spends).toBe(2);

      wait(SECOND);
      await check();

      expect(spends).toBe(2);
    });

    it('that is slow to be mined is not sent again, but settled once it is', async () => {
      spend = async (send) => {
        throw new TxTimedOutError(5, send() as `th_${string}`);
      };
      await visit();
      spend = succeed;
      wait(HOUR);
      await visit();
      expect(isPaid(await status())).toBe(false);

      onChain.add('th_1');
      await visit();

      expect(sent).toEqual([payout]);
      expect(isPaid(await status())).toBe(true);
    });

    it('that cannot be saved is not sent again, but settled later', async () => {
      const restore = await refuseWrites(
        ds,
        table,
        'UPDATE',
        `NEW.status = 'paid'`,
      );
      await visit();
      await restore();
      expect(isPaid(await status())).toBe(false);

      await visit();

      expect(sent).toEqual([payout]);
      expect(isPaid(await status())).toBe(true);
    });

    it.each([
      ['is not sent again when it is on the chain', true],
      ['is sent again when it never got there', false],
    ])('whose answer is lost %s', async (_case, arrived) => {
      const rawTx = encode(Buffer.from('a signed spend'), Encoding.Transaction);
      spend = async (send) => {
        if (arrived) {
          send();
          onChain.add(buildTxHash(rawTx));
        }
        throw Object.assign(new Error('socket hang up'), { rawTx });
      };
      await visit();
      spend = succeed;
      wait(HOUR);
      await visit();

      expect(sent).toEqual([payout]);
      expect(isPaid(await status())).toBe(true);
    });

    it('that a crash cut short is not sent again, but every visit warns about it', async () => {
      // Nothing can be saved after the claim, as when the process dies there.
      const restore = await refuseWrites(
        ds,
        table,
        'UPDATE',
        `OLD.tx_hash LIKE '%in_progress%'`,
      );
      spend = async () => {
        throw new Error('the process died');
      };
      await visit();
      await restore();
      spend = succeed;
      const warn = jest.spyOn(Logger.prototype, 'warn');

      for (const visits of [1, 2]) {
        wait(HOUR);
        await visit();
        const warnings = warn.mock.calls.filter(([message]) =>
          /payout.* stuck in-progress/.test(message),
        );
        expect(warnings).toHaveLength(visits);
        expect(warnings[0][0]).toContain(ANN);
      }
      expect(spends).toBe(1);
      expect(sent).toEqual([]);
      expect(isPaid(await status())).toBe(false);
    });

    it('is sent once when the page is opened again meanwhile', async () => {
      let started: () => void;
      let finish: () => void;
      const sending = new Promise<void>((resolve) => (started = resolve));
      const mined = new Promise<void>((resolve) => (finish = resolve));
      spend = async (send) => {
        started();
        await mined;
        return succeed(send);
      };

      const first = visit();
      await sending;
      expect(await status()).toMatchObject({ tx_hash: null });
      const second = visit();
      // A second payout would queue behind the first, so give it time to.
      await Promise.race([
        second,
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
      finish();
      await Promise.all([first, second]);

      expect(sent).toEqual([payout]);
      expect(isPaid(await status())).toBe(true);
    });
  });

  describe('opening the page', () => {
    it('checks and pays like the button does', async () => {
      await link(ANN, 'ann');
      await refer();

      await visit();

      expect(sent).toEqual(['welcome: 5', 'post: 10']);
      expect(await attempts()).toEqual(['page_refresh succeeded']);
      x.reads = [];
      await visit();
      expect(x.reads).toEqual([]);
      expect(await attempts()).toHaveLength(1);
    });

    it('does nothing for an address without X or outside the program', async () => {
      await link(ANN, 'ann');
      await setLink(ANN);
      await setLink(BOB, 'bob');

      await Promise.all([visit(), visit(BOB), visit('ct_nope')]);

      expect(x.reads).toEqual([]);
      expect(await attempts()).toEqual([]);
    });

    it('pays the welcome reward only for the X account that earned it', async () => {
      await link(ANN, 'ann');
      await refer();
      spend = async () => {
        throw new Error('nonce is used');
      };
      await visit();
      spend = succeed;
      wait(HOUR);

      await setLink(ANN, 'bob');
      for (let day = 0; day < 2; day++) {
        await visit();
        nextDay();
      }
      await visit();
      expect(sent).toEqual(['post: 10']);

      await setLink(ANN, 'ann');
      nextDay();
      await visit();
      expect(sent).toEqual(['post: 10', 'welcome: 5']);
    });

    it('pays what is owed only while X is linked', async () => {
      await link(ANN, 'ann');
      await refer();
      spend = async () => {
        throw new Error('nonce is used');
      };
      await visit();
      spend = succeed;
      wait(HOUR);

      await setLink(ANN);
      await visit();
      expect(sent).toEqual([]);

      await setLink(ANN, 'ann');
      await visit();
      expect(sent).toEqual(['welcome: 5', 'post: 10']);
    });

    it('can be repeated after we failed', async () => {
      await link(ANN, 'ann');
      await refer();
      const restore = await refuseWrites(ds, 'profile_x_post_reward_ledger');

      await visit();
      await restore();
      expect(sent).toEqual([]);
      await visit();

      expect(sent).toEqual(['welcome: 5', 'post: 10']);
      expect(await attempts()).toEqual([
        'page_refresh failed recheck_failed',
        'page_refresh succeeded',
      ]);
    });
  });

  describe('the status', () => {
    it('hides the X account while it is not linked, but not what was paid', async () => {
      await link(ANN, 'ann');
      await refer();
      const linked = await check();

      await setLink(ANN);
      expect(await status()).toMatchObject({
        status: 'paid',
        x_username: null,
        x_user_id: null,
        referral_link: null,
        follower_count: null,
        current_streak_days: 0,
        next_check_allowed_at: null,
        per_post_total_paid_count: 1,
        tx_hash: 'th_1',
      });

      await setLink(ANN, 'ann');
      expect(await status()).toEqual(linked);
    });

    it('adds up what was paid and shows the latest bonus', async () => {
      await link(ANN, 'ann');
      const rows = [
        { status: 'paid', amount_aettos: '7' },
        { status: 'paid', amount_aettos: '8' },
        { status: 'paid', amount_aettos: 'oops' },
        { status: 'failed', amount_aettos: '100' },
      ].map((row, i) => ({ ...row, address: ANN, x_user_id: '100', i }));
      await ds
        .getRepository(ProfileXPostRewardLedger)
        .insert(
          rows.map(({ i, ...row }) => ({ ...row, tweet_id: `${i}` })) as any,
        );
      await ds.getRepository(ProfileXStreakBonusReward).insert(
        rows.map(({ i, ...row }) => ({
          ...row,
          streak_completed_day: `2026-12-0${i + 1}`,
        })) as any,
      );

      expect(await status()).toMatchObject({
        per_post_total_paid_count: 2,
        per_post_total_paid_aettos: '15',
        streak_bonus_total_paid_aettos: '15',
        streak_bonus_status: 'failed',
      });
    });
  });

  it('pays out no amount it cannot read', async () => {
    await link(ANN, 'ann');
    const owed = { address: ANN, x_user_id: '100', amount_aettos: '1.5' };
    await ds
      .getRepository(ProfileXPostRewardLedger)
      .insert({ ...owed, tweet_id: '1' });
    await ds
      .getRepository(ProfileXStreakBonusReward)
      .insert({ ...owed, streak_completed_day: '2026-12-01' });

    await visit();

    expect(spends).toBe(0);
    expect((await status()).streak_bonus_status).toBe('failed');
  });

  it('does nothing while the program is off, but still shows what was paid', async () => {
    await link(ANN, 'ann');
    await refer();
    await check();
    nextDay();
    x.reads = [];
    configure({ PROFILE_X_POSTING_REWARD_ENABLED: false });

    await link(BOB, 'bob');
    await visit();
    for (const request of [check(), service.getOrCreateReferralLink(ANN)]) {
      await expect(request).rejects.toMatchObject({ status: 503 });
    }

    expect(x.reads).toEqual([]);
    expect(await status()).toMatchObject({
      status: 'paid',
      per_post_total_paid_count: 1,
    });
    expect(await status(BOB)).toMatchObject({
      status: 'not_started',
      error: 'Posting rewards are temporarily unavailable.',
    });
    expect(await ds.getRepository(ProfileXPostingReward).count()).toBe(1);
  });
});
