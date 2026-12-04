import { Repository } from 'typeorm';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { ProfileXPostingReward } from '../entities/profile-x-posting-reward.entity';
import { ProfileXPostRewardLedger } from '../entities/profile-x-post-reward-ledger.entity';
import { ProfileXStreakBonusReward } from '../entities/profile-x-streak-bonus-reward.entity';
import { ProfileXPostingRewardService } from './profile-x-posting-reward.service';

jest.mock('../profile.constants', () => ({
  ...jest.requireActual('../profile.constants'),
  PROFILE_X_POSTING_REWARD_ENABLED: true,
  PROFILE_X_POSTING_REWARD_ENABLE_POST_FETCH: true,
  PROFILE_X_POSTING_REWARD_KEYWORDS: ['superhero.com'],
  PROFILE_X_POSTING_REWARD_RETRY_BASE_SECONDS: 30,
  PROFILE_X_POSTING_REWARD_RETRY_MAX_SECONDS: 3600,
  PROFILE_X_REWARD_DAILY_CAP_HOURS: 24,
  PROFILE_X_REWARD_MIN_FOLLOWERS: 0,
  PROFILE_X_FOLLOWER_TIERS: [],
  PROFILE_X_ONBOARDING_REWARD_ENABLED: true,
  PROFILE_X_ONBOARDING_THRESHOLD: 1,
  PROFILE_X_ONBOARDING_REWARD_AMOUNT_AE: '1',
  PROFILE_X_ONBOARDING_REWARD_PRIVATE_KEY: 'sk_test',
  PROFILE_X_PERPOST_REWARD_ENABLED: false,
  PROFILE_X_REWARD_STREAK_BONUS_ENABLED: false,
}));

const describeWithDb = process.env.DB_HOST ? describe : describe.skip;
const ADDRESS = 'ak_2EZDUTjrzPUikzNereYcBHMYHXaLTn9F6SJJhw6kDEiP4F4Amo';
const START = new Date('2026-12-01T12:00:00Z');

type XRead = { response: { ok: boolean; status: number }; body: unknown };
const xReply = (status: number, body: unknown = {}): XRead => ({
  response: { ok: status === 200, status },
  body,
});
const X_USER = xReply(200, {
  data: {
    id: '100',
    username: 'poster',
    public_metrics: { followers_count: 500 },
  },
});

// Real Postgres: the bug lives in what TypeORM's save() writes back, and the
// unit fakes can't show what a write actually stored.
describeWithDb('X scan state save (integration)', () => {
  let db: IsolatedDb;
  let rewards: Repository<ProfileXPostingReward>;
  let service: ProfileXPostingRewardService;
  let spend: jest.Mock;
  let lookupUser: () => Promise<XRead>;
  let timeline: unknown[];

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [
        ProfileXPostingReward,
        ProfileXPostRewardLedger,
        ProfileXStreakBonusReward,
      ],
      migrations: [],
    });
    await db.dataSource.synchronize();
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  beforeEach(async () => {
    // Only Date is faked; the DB driver still needs real timers.
    jest.useFakeTimers({
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    jest.setSystemTime(START);
    rewards = db.dataSource.getRepository(ProfileXPostingReward);
    await rewards.clear();
    let sent = 0;
    spend = jest.fn(async () => ({ hash: `th_send${++sent}` }));
    lookupUser = async () => X_USER;
    timeline = [];
    service = new ProfileXPostingRewardService(
      rewards,
      {
        findOne: async () => ({ address: ADDRESS, links: { x: 'poster' } }),
      } as any,
      db.dataSource,
      { sdk: { spend } } as any,
      {
        enqueueSpend: async (_key: string, work: () => Promise<unknown>) =>
          work(),
        getRewardAccount: () => ({ address: 'ak_sponsor' }),
      } as any,
      // The X API: a user lookup, or the user's timeline.
      {
        getXAppAccessToken: async () => 'token',
        fetchXReadWithAuthFallback: async (path: string) =>
          path.includes('/tweets?')
            ? xReply(200, { data: timeline, meta: {} })
            : lookupUser(),
      } as any,
      db.dataSource.getRepository(ProfileXPostRewardLedger),
      db.dataSource.getRepository(ProfileXStreakBonusReward),
      { record: jest.fn().mockResolvedValue(undefined) } as any,
    );
    // Earned, unbound, and backing off after a failed send.
    await rewards.insert({
      address: ADDRESS,
      x_username: 'poster',
      x_user_id: '100',
      rewarded_x_user_id: null,
      referral_code: 'refcode00001',
      qualified_posts_count: 1,
      current_streak_days: 0,
      x_lookup_failure_count: 0,
      status: 'failed',
      tx_hash: null,
      retry_count: 1,
      next_retry_at: new Date(START.getTime() + 30_000),
      verified_at: new Date(START.getTime() - 86_400_000),
      last_x_api_scan_at: null,
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // Page load A starts a scan before the backoff ends; page load B arrives
  // after it ends, while A is still waiting on X, and pays.
  const payDuringScan = async (lookup: XRead) => {
    let entered!: () => void;
    let release!: () => void;
    const lookupStarted = new Promise<void>((resolve) => (entered = resolve));
    const lookupReleased = new Promise<void>((resolve) => (release = resolve));
    lookupUser = async () => {
      entered();
      await lookupReleased;
      return lookup;
    };

    const scan = service.refreshInBackgroundIfDue(ADDRESS);
    await lookupStarted;
    jest.setSystemTime(START.getTime() + 31_000);
    await service.refreshInBackgroundIfDue(ADDRESS);
    expect(spend).toHaveBeenCalledTimes(1);

    release();
    await scan;
  };

  it('does not pay onboarding again when the scan finishes', async () => {
    await payDuringScan(X_USER);

    expect(spend).toHaveBeenCalledTimes(1);
    expect(await rewards.findOneBy({ address: ADDRESS })).toMatchObject({
      status: 'paid',
      tx_hash: 'th_send1',
      rewarded_x_user_id: '100',
    });
  }, 30_000);

  it('keeps the payout and its binding when the scan stops early', async () => {
    await payDuringScan(xReply(503));

    expect(await rewards.findOneBy({ address: ADDRESS })).toMatchObject({
      status: 'paid',
      tx_hash: 'th_send1',
      rewarded_x_user_id: '100',
      error: 'x_lookup_unavailable',
    });
    // The next page load finds nothing to settle.
    await service.refreshInBackgroundIfDue(ADDRESS);
    expect(spend).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('still saves the blocked status on an identity conflict', async () => {
    // Same handle, already paid on another address.
    await rewards.insert({
      address: 'ak_otherclaimant',
      x_username: 'poster',
      status: 'paid',
    });

    await service.refreshInBackgroundIfDue(ADDRESS);

    expect(await rewards.findOneBy({ address: ADDRESS })).toMatchObject({
      status: 'blocked_x_identity_conflict',
      error: 'x_identity_already_rewarded',
    });
    expect(spend).not.toHaveBeenCalled();
  }, 30_000);

  it('saves a normal scan and binds the identity it earned with', async () => {
    // Paid before binding existed, so only the scan can bind.
    await rewards.update(
      { address: ADDRESS },
      {
        status: 'paid',
        tx_hash: 'th_old',
        qualified_posts_count: 0,
        next_retry_at: null,
      },
    );
    timeline = [
      {
        id: '9001',
        text: 'gm superhero.com',
        created_at: START.toISOString(),
      },
    ];

    await service.refreshInBackgroundIfDue(ADDRESS);

    expect(await rewards.findOneBy({ address: ADDRESS })).toMatchObject({
      rewarded_x_user_id: '100',
      qualified_posts_count: 1,
      last_scanned_tweet_id: '9001',
      follower_count: 500,
      status: 'paid',
      tx_hash: 'th_old',
    });
    expect(spend).not.toHaveBeenCalled();
  }, 30_000);
});
