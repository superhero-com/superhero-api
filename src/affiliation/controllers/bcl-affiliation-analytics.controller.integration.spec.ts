import 'dotenv/config';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import moment from 'moment';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { ProfileXInviteMilestoneReward } from '@/profile/entities/profile-x-invite-milestone-reward.entity';
import { ProfileXInvite } from '@/profile/entities/profile-x-invite.entity';
import { ProfileXPostRewardLedger } from '@/profile/entities/profile-x-post-reward-ledger.entity';
import { ProfileXPostingReward } from '@/profile/entities/profile-x-posting-reward.entity';
import { ProfileXStreakBonusReward } from '@/profile/entities/profile-x-streak-bonus-reward.entity';
import {
  PROFILE_X_ONBOARDING_REWARD_AMOUNT_AE,
  PROFILE_X_REWARD_MIN_FOLLOWERS,
} from '@/profile/profile.constants';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { Invitation } from '../entities/invitation.entity';
import { AffiliationAnalyticsGuard } from '../guards/affiliation-analytics.guard';
import { BclAffiliationAnalyticsService } from '../services/bcl-affiliation-analytics.service';
import { BclAffiliationAnalyticsController } from './bcl-affiliation-analytics.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const ENTITIES = [
  Invitation,
  ProfileXInvite,
  ProfileXInviteMilestoneReward,
  ProfileXPostRewardLedger,
  ProfileXPostingReward,
  ProfileXStreakBonusReward,
  Tx,
];
const MARCH_1_TO_3 = 'start_date=2026-03-01&end_date=2026-03-03';
const TX_HASH = 'th_2aBcDeFgHiJkLmNoPqRsTuVwXyZ';
const AE = (amount: number) => `${amount}${'0'.repeat(18)}`;
/** Noon of a day in 2026, given as `MM-DD`. */
const on = (day: string) => new Date(`2026-${day}T12:00:00`);

d('/bcl-affiliation/analytics (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let app: INestApplication;
  let serial = 0;

  const get = async (path: string, status = 200) =>
    (
      await request(app.getHttpServer())
        .get(`/bcl-affiliation/analytics${path}`)
        .expect(status)
    ).body;

  const invite = (
    sender_address: string,
    created: string,
    fields: { amount?: string; invitee_address?: string } = {},
    closed?: ['claimed' | 'revoked', string],
  ) =>
    ds.getRepository(Invitation).insert({
      tx_hash: `th_${++serial}`,
      block_height: 1,
      sender_address,
      receiver_address: `ak_temporary${serial}`,
      created_at: on(created),
      ...(closed && { status: closed[0], status_updated_at: on(closed[1]) }),
      ...fields,
    });
  const wallet = (
    address: string,
    fields: Partial<ProfileXPostingReward> = {},
  ) =>
    ds.getRepository(ProfileXPostingReward).insert({
      address,
      x_username: `${address}_x`,
      verified_at: on('03-01'),
      created_at: on('03-01'),
      ...fields,
    });
  const perPost = (
    address: string,
    status: string,
    fields: Partial<ProfileXPostRewardLedger> = {},
  ) =>
    ds.getRepository(ProfileXPostRewardLedger).insert({
      address,
      x_user_id: address,
      tweet_id: String(++serial),
      tweet_utc_day: '2026-03-02',
      reward_kind: 'per_post',
      amount_aettos: AE(10),
      status,
      created_at: on('03-02'),
      ...fields,
    } as any);
  const streak = (
    address: string,
    status: string,
    fields: Partial<ProfileXStreakBonusReward> = {},
  ) =>
    ds.getRepository(ProfileXStreakBonusReward).insert({
      address,
      x_user_id: address,
      streak_length: 10,
      streak_completed_day: '2026-03-02',
      amount_aettos: AE(50),
      status,
      ...fields,
    } as any);

  beforeAll(async () => {
    db = await createIsolatedDatabase({ entities: ENTITIES, migrations: [] });
    ds = db.dataSource;
    await ds.synchronize();
    const module = await Test.createTestingModule({
      controllers: [BclAffiliationAnalyticsController],
      providers: [
        BclAffiliationAnalyticsService,
        ...ENTITIES.map((entity) => ({
          provide: getRepositoryToken(entity),
          useValue: ds.getRepository(entity as any),
        })),
      ],
    })
      .overrideGuard(AffiliationAnalyticsGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    const tables = ENTITIES.map((entity) => ds.getMetadata(entity).tableName);
    await ds.query(`TRUNCATE ${tables.join(', ')} CASCADE`);
  });

  describe('GET /', () => {
    it('counts invitations by the day each thing happened', async () => {
      await invite('ak_a', '02-28', { amount: '100' });
      await invite('ak_a', '03-01', { amount: '1.5', invitee_address: 'ak_x' });
      await invite(
        'ak_a',
        '03-01',
        { amount: '2.5', invitee_address: 'ak_y' },
        ['claimed', '03-03'],
      );
      await invite('ak_b', '03-03', { amount: '' }, ['revoked', '03-03']);
      await invite('ak_b', '03-04', { amount: '100' });

      const { series, summary } = await get(`?${MARCH_1_TO_3}`);

      expect(series).toEqual([
        {
          date: '2026-03-01',
          registered: 2,
          redeemed: 0,
          revoked: 0,
          amount_ae_registered: 4,
        },
        {
          date: '2026-03-02',
          registered: 0,
          redeemed: 0,
          revoked: 0,
          amount_ae_registered: 0,
        },
        {
          date: '2026-03-03',
          registered: 1,
          redeemed: 1,
          revoked: 1,
          amount_ae_registered: 0,
        },
      ]);
      expect(summary).toEqual({
        total_registered: 3,
        total_redeemed: 1,
        total_revoked: 1,
        total_outstanding: 1,
        unique_inviters: 2,
        unique_invitees: 2,
        unique_redeemers: 1,
        total_amount_ae_registered: 4,
        avg_amount_ae_per_registered: 4 / 3,
        avg_amount_ae_per_inviter: 2,
        redeemed_rate: 1 / 3,
        revoked_rate: 1 / 3,
      });
    });

    it('counts as outstanding what was registered in the range and is still open', async () => {
      await invite('ak_a', '03-01');
      await invite('ak_a', '03-01', {}, ['claimed', '03-20']);
      // Registered earlier, closed in the range.
      await invite('ak_a', '02-01', {}, ['claimed', '03-02']);
      await invite('ak_a', '02-01', {}, ['revoked', '03-02']);
      await invite('ak_a', '02-01', {}, ['revoked', '03-02']);

      const { summary } = await get(`?${MARCH_1_TO_3}`);

      expect(summary).toMatchObject({
        total_registered: 2,
        total_redeemed: 1,
        total_revoked: 2,
        total_outstanding: 1,
      });
    });

    it('answers with zeros when there is nothing', async () => {
      const { summary, xVerification } = await get(`?${MARCH_1_TO_3}`);

      expect(new Set(Object.values(summary))).toEqual(new Set([0]));
      expect(xVerification.summary).toEqual({ total_verified_users: 0 });
    });

    it('covers the last two weeks, today included, unless told otherwise', async () => {
      const day = (daysAgo: number) =>
        moment().subtract(daysAgo, 'days').format('MM-DD');
      const today = moment().format('YYYY-MM-DD');
      for (const created_at of [
        new Date(),
        moment().subtract(14, 'days').startOf('day').toDate(),
        moment().subtract(15, 'days').endOf('day').toDate(),
      ]) {
        await invite('ak_a', day(0));
        await ds
          .getRepository(Invitation)
          .update({ tx_hash: `th_${serial}` }, { created_at });
      }

      const { series, summary } = await get('');

      expect(summary.total_registered).toBe(2);
      expect(series).toHaveLength(15);
      expect(series.at(-1)).toMatchObject({ date: today, registered: 1 });
    });
  });

  describe('GET /top-inviters', () => {
    it('ranks by invitations, then by amount', async () => {
      await invite('ak_few', '03-01', { amount: '500' });
      await invite('ak_poor', '03-01', { amount: '1' });
      await invite('ak_poor', '03-02', { amount: '1' }, ['revoked', '03-02']);
      await invite('ak_rich', '03-01', { amount: '5' }, ['claimed', '03-02']);
      await invite('ak_rich', '03-02', { amount: '5' });

      const { items } = await get(`/top-inviters?${MARCH_1_TO_3}&limit=2`);

      expect(items).toEqual([
        {
          inviter: 'ak_rich',
          registered_count: 2,
          total_amount_ae: 10,
          redeemed_count: 1,
          revoked_count: 0,
          pending_count: 1,
        },
        {
          inviter: 'ak_poor',
          registered_count: 2,
          total_amount_ae: 2,
          redeemed_count: 0,
          revoked_count: 1,
          pending_count: 1,
        },
      ]);
    });

    it('counts as pending what was registered in the range and is still open', async () => {
      await invite('ak_a', '03-01');
      await invite('ak_a', '02-01', {}, ['claimed', '03-02']);
      await invite('ak_a', '02-01', {}, ['revoked', '03-02']);

      const { items } = await get(`/top-inviters?${MARCH_1_TO_3}`);

      expect(items).toEqual([
        expect.objectContaining({
          registered_count: 1,
          redeemed_count: 1,
          revoked_count: 1,
          pending_count: 1,
        }),
      ]);
    });
  });

  it('GET /x-verification counts linked wallets by the day they verified', async () => {
    await wallet('ak_1', { verified_at: on('03-01') });
    await wallet('ak_2', { verified_at: on('03-01') });
    await wallet('ak_3', { verified_at: on('03-03') });
    await wallet('ak_unlinked', { x_username: null });
    await wallet('ak_never', { verified_at: null });
    await wallet('ak_later', { verified_at: on('03-04') });

    const { series, summary } = await get(`/x-verification?${MARCH_1_TO_3}`);

    expect(
      series.map((day: any) => [
        day.date,
        day.daily_new_verified,
        day.cumulative_verified,
      ]),
    ).toEqual([
      ['2026-03-01', 2, 2],
      ['2026-03-02', 0, 2],
      ['2026-03-03', 1, 3],
    ]);
    expect(summary).toEqual({ total_verified_users: 3 });
  });

  it('GET /x-invite counts codes created and friends who took one', async () => {
    const code = (code: string, created: string, bound?: string) =>
      ds.getRepository(ProfileXInvite).insert({
        inviter_address: 'ak_a',
        code,
        created_at: on(created),
        ...(bound && {
          status: 'bound',
          invitee_address: `ak_${code}`,
          bound_at: on(bound),
        }),
      });
    await code('open', '03-01');
    await code('taken', '03-01', '03-02');
    await code('late', '03-01', '03-04');
    await code('early', '02-01', '03-02');

    const { series, summary } = await get(`/x-invite?${MARCH_1_TO_3}`);

    expect(
      series.map((day: any) => [day.created_codes, day.invited_users]),
    ).toEqual([
      [3, 0],
      [0, 2],
      [0, 0],
    ]);
    expect(summary).toEqual({
      total_created_codes: 3,
      total_invited_users: 2,
      invite_bind_rate: 2 / 3,
    });
  });

  describe('GET /x-onboarding', () => {
    const scanned = { last_x_api_scan_at: on('03-02') };

    it('narrows from linked to paid, and says what stops the rest', async () => {
      const enough = {
        ...scanned,
        follower_count: PROFILE_X_REWARD_MIN_FOLLOWERS,
      };
      await wallet('ak_never');
      await wallet('ak_small', {
        ...scanned,
        follower_count: PROFILE_X_REWARD_MIN_FOLLOWERS - 1,
        error: 'below_min_followers',
      });
      await wallet('ak_silent', { ...enough, follower_tier_index: 0 });
      // A scan cut short is a notice, not what stops this wallet.
      await wallet('ak_waiting', {
        ...enough,
        follower_tier_index: 1,
        qualified_posts_count: 1,
        error: 'x_posts_scan_truncated',
      });
      // Paid, then linked another handle, which resets what was scanned.
      await wallet('ak_paid', { status: 'paid', follower_tier_index: 1 });
      await wallet('ak_outside', { verified_at: on('02-01'), status: 'paid' });
      await perPost('ak_paid', 'paid');
      await perPost('ak_paid', 'paid', { tweet_utc_day: '2026-03-01' });
      await perPost('ak_waiting', 'failed');
      await perPost('ak_outside', 'paid', { created_at: on('02-02') });
      await streak('ak_paid', 'paid');
      await streak('ak_waiting', 'pending');

      const { funnel, blockers, tiers, series, summary } = await get(
        `/x-onboarding?${MARCH_1_TO_3}`,
      );

      expect(
        funnel.map((stage: any) => [stage.key, stage.count, stage.rate]),
      ).toEqual([
        ['linked_x', 5, 1],
        ['scanned', 4, 0.8],
        ['follower_eligible', 3, 0.6],
        ['qualifying_post', 2, 0.4],
        ['onboarding_paid', 1, 0.2],
      ]);
      expect(blockers).toHaveLength(4);
      expect(blockers).toEqual(
        expect.arrayContaining([
          { reason: 'never_checked', count: 1 },
          { reason: 'below_min_followers', count: 1 },
          { reason: 'no_qualifying_post', count: 1 },
          { reason: 'awaiting_payout', count: 1 },
        ]),
      );
      expect(tiers).toEqual([
        { tier_index: 0, count: 1 },
        { tier_index: 1, count: 2 },
      ]);
      expect(series).toEqual([
        { date: '2026-03-01', linked: 5, per_post_paid: 0 },
        { date: '2026-03-02', linked: 0, per_post_paid: 2 },
        { date: '2026-03-03', linked: 0, per_post_paid: 0 },
      ]);
      expect(summary).toMatchObject({
        per_post_earning: 1,
        streak_bonus_paid: 1,
        conversion_rate: 0.2,
        total_paid_ae: 70,
      });
    });

    it('counts a wallet for every step before the one it reached', async () => {
      // Neither has the numbers of the earlier steps, e.g. after a reset.
      await wallet('ak_posted', { qualified_posts_count: 1 });
      await wallet('ak_followed', {
        follower_count: PROFILE_X_REWARD_MIN_FOLLOWERS,
      });

      const { funnel } = await get(`/x-onboarding?${MARCH_1_TO_3}`);

      expect(funnel.map((stage: any) => [stage.key, stage.count])).toEqual([
        ['linked_x', 2],
        ['scanned', 2],
        ['follower_eligible', 2],
        ['qualifying_post', 1],
        ['onboarding_paid', 0],
      ]);
    });

    it('answers with zeros when nobody linked X', async () => {
      const { funnel, summary } = await get(`/x-onboarding?${MARCH_1_TO_3}`);

      expect(funnel.map((stage: any) => stage.rate)).toEqual([0, 0, 0, 0, 0]);
      expect(summary.conversion_rate).toBe(0);
    });
  });

  // The queries behind this page are in bcl-affiliation-x-explorer.e2e.spec.ts.
  describe('GET /x-explorer', () => {
    const scanned = { last_x_api_scan_at: on('03-02'), follower_count: 5000 };
    const explore = async () => {
      const { users, summary } = await get(`/x-explorer?${MARCH_1_TO_3}`);
      return { user: users[0], summary };
    };

    it.each([
      ['a wallet nobody checked yet', {}, false, /never scanned/i],
      ['a checked wallet', scanned, true, /^eligible$/i],
      [
        'a check that hit the post limit',
        { ...scanned, error: 'x_posts_scan_truncated' },
        true,
        /^eligible$/i,
      ],
      [
        'a failed payout',
        { ...scanned, error: 'payout_send_failed' },
        true,
        /payout failed/i,
      ],
      [
        'an X outage',
        { ...scanned, error: 'x_lookup_unavailable' },
        false,
        /X could not be reached/,
      ],
      [
        'a code it does not know',
        { ...scanned, error: 'brand_new_code' },
        false,
        /unrecognised/,
      ],
    ])(
      'says whether %s is eligible',
      async (_label, fields, eligible, label) => {
        await wallet('ak_1', fields);

        const { user, summary } = await explore();

        expect(user.eligibility).toMatchObject({
          eligible,
          label: expect.stringMatching(label),
          code: (fields as { error?: string }).error ?? null,
        });
        expect(summary.eligible_users).toBe(eligible ? 1 : 0);
      },
    );

    it('says which number a wallet failed on, even one that was paid before', async () => {
      await wallet('ak_1', {
        ...scanned,
        follower_count: 7,
        status: 'paid',
        tx_hash: TX_HASH,
        error: 'below_min_followers',
      });

      const { user } = await explore();

      expect(user.eligibility.eligible).toBe(false);
      expect(user.eligibility.detail).toBe(
        `7 followers, needs ${PROFILE_X_REWARD_MIN_FOLLOWERS} (was paid earlier, no longer qualifying)`,
      );
      // Why it no longer qualifies is not why a payout failed.
      expect(user.payouts).toEqual([
        expect.objectContaining({ status: 'paid', error: null }),
      ]);
    });

    it.each([
      ['paid', 'paid', TX_HASH, null, PROFILE_X_ONBOARDING_REWARD_AMOUNT_AE],
      // The next check overwrites the error; the status stays.
      ['failed', 'failed', null, 'below_min_followers', '0'],
      ['pending', 'failed', '__posting_reward_payout_in_progress__', null, '0'],
      ['pending', 'failed', TX_HASH, 'payout_confirmation_pending', '0'],
    ])(
      'shows an onboarding payout as %s for status %s, hash %s, error %s',
      async (shown, status, tx_hash, error, total) => {
        await wallet('ak_1', { ...scanned, status, tx_hash, error } as any);

        const { user, summary } = await explore();

        const linked = tx_hash === TX_HASH;
        expect(user.payouts).toEqual([
          expect.objectContaining({
            kind: 'onboarding',
            status: shown,
            tx_hash: linked ? TX_HASH : null,
            explorer_url: linked
              ? expect.stringMatching(`/transactions/${TX_HASH}$`)
              : null,
          }),
        ]);
        expect(user.total_ae_paid).toBe(total);
        expect(summary).toMatchObject({
          payouts_paid: shown === 'paid' ? 1 : 0,
          payouts_failed: shown === 'failed' ? 1 : 0,
        });
      },
    );

    it('shows no payout for a wallet that never had one', async () => {
      await wallet('ak_1', scanned);

      expect((await explore()).user).toMatchObject({
        payouts: [],
        total_ae_paid: '0',
      });
    });

    it('adds up only what was sent', async () => {
      await wallet('ak_1', scanned);
      await streak('ak_1', 'paid', { tx_hash: TX_HASH });
      await streak('ak_1', 'pending', {
        streak_completed_day: '2026-03-01',
        tx_hash: '__streak_bonus_payout_in_progress__',
      });
      await perPost('ak_1', 'paid', { tx_hash: `${TX_HASH}2` });

      const { user, summary } = await explore();

      expect(
        user.payouts
          .map((p: any) => [p.kind, p.amount_ae, p.status, p.tx_hash])
          .sort(),
      ).toEqual([
        ['per_post', '10', 'paid', `${TX_HASH}2`],
        ['streak_bonus', '50', 'paid', TX_HASH],
        ['streak_bonus', '50', 'pending', null],
      ]);
      expect(user.total_ae_paid).toBe('60');
      expect(summary).toMatchObject({ total_ae_paid: '60', payouts_paid: 2 });
    });
  });

  it.each(['', '/x-verification', '/x-invite', '/x-onboarding', '/x-explorer'])(
    'refuses a malformed date on "%s"',
    async (path) => {
      await get(`${path}?start_date=yesterday`, 400);
      await get(`${path}?end_date=03/01/2026`, 400);
    },
  );
});
