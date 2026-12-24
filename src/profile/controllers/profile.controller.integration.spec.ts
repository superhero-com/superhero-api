import 'dotenv/config';
import { encode, Encoding } from '@aeternity/aepp-sdk';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { Account } from '@/account/entities/account.entity';
import { AeSdkService } from '@/ae/ae-sdk.service';
import { Invitation } from '@/affiliation/entities/invitation.entity';
import { SocialGraphService } from '@/plugins/social-graph/social-graph.service';
import { ProfileMediaService } from '@/profile-media/profile-media.service';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { ProfileCache } from '../entities/profile-cache.entity';
import { ProfileXInviteChallenge } from '../entities/profile-x-invite-challenge.entity';
import { ProfileXInviteCredit } from '../entities/profile-x-invite-credit.entity';
import { ProfileXInviteMilestoneReward } from '../entities/profile-x-invite-milestone-reward.entity';
import { ProfileXInvite } from '../entities/profile-x-invite.entity';
import { ProfileReadService } from '../services/profile-read.service';
import { ProfileSpendQueueService } from '../services/profile-spend-queue.service';
import { ProfileXInviteService } from '../services/profile-x-invite.service';
import { ProfileXPostingRewardService } from '../services/profile-x-posting-reward.service';
import { ProfileController } from './profile.controller';

jest.mock('../profile.constants', () => ({
  ...jest.requireActual('../profile.constants'),
  PROFILE_X_INVITE_MILESTONE_THRESHOLD: 10,
}));

const d = process.env.DB_HOST ? describe : describe.skip;

const [alice, bob, carol, stranger] = [1, 2, 3, 4].map((id) =>
  encode(Buffer.alloc(32, id), Encoding.AccountAddress),
);

d('Profile routes (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;

  const get = async (path: string) =>
    (await request(app.getHttpServer()).get(path).expect(200)).body;
  const names = (items: any[]) => items.map((item) => item.public_name);

  beforeAll(async () => {
    const entities = [
      Account,
      Invitation,
      ProfileCache,
      ProfileXInvite,
      ProfileXInviteChallenge,
      ProfileXInviteCredit,
      ProfileXInviteMilestoneReward,
    ];
    db = await createIsolatedDatabase({ entities, migrations: [] });
    const { dataSource } = db;
    await dataSource.synchronize();

    await dataSource.getRepository(Account).insert([
      {
        address: alice,
        chain_name: 'alice.chain',
        links: { bio: ' Linked bio ', site: 'alice.example', x: '@AliceOnX' },
      },
      { address: bob, links: { prefaens: 'bobby.chain' } },
    ]);
    await dataSource.getRepository(ProfileCache).insert([
      {
        address: alice,
        fullname: 'Alice A.',
        bio: 'Old bio',
        chain_name: 'frozen.chain',
        updated_at: new Date('2026-01-02'),
      },
      { address: bob, updated_at: new Date('2026-01-03') },
      {
        address: carol,
        username: 'carol',
        bio: 'Only cached',
        updated_at: new Date('2026-01-01'),
      },
    ]);

    let sent = 0;
    const invitation = (
      sender_address: string,
      status: string,
      amount: string,
      invitee_address?: string,
    ) => ({
      sender_address,
      status,
      amount,
      invitee_address,
      receiver_address: `ak_temporary_${++sent}`,
      tx_hash: `th_${sent}`,
      block_height: sent,
    });
    await dataSource
      .getRepository(Invitation)
      .insert([
        invitation(alice, 'pending', '1.5'),
        invitation(alice, 'pending', '10'),
        invitation(alice, 'pending', '0.25'),
        invitation(alice, 'claimed', '2', bob),
        invitation(alice, 'claimed', '3', carol),
        invitation(alice, 'revoked', '4'),
        invitation(bob, 'claimed', '100', alice),
      ]);
    await dataSource.getRepository(ProfileXInviteCredit).insert(
      [bob, carol].map((invitee_address) => ({
        inviter_address: alice,
        invitee_address,
        invite_code: 'abc123def456',
      })),
    );

    const module = await Test.createTestingModule({
      controllers: [ProfileController],
      providers: [
        ProfileReadService,
        ProfileXInviteService,
        ...entities.map((entity) => ({
          provide: getRepositoryToken(entity),
          useValue: dataSource.getRepository(entity as any),
        })),
        { provide: DataSource, useValue: dataSource },
        {
          provide: SocialGraphService,
          useValue: { isConfigured: () => false },
        },
        { provide: ProfileMediaService, useValue: { config: {} } },
        { provide: AeSdkService, useValue: {} },
        { provide: ProfileSpendQueueService, useValue: {} },
        {
          provide: ProfileXPostingRewardService,
          useValue: {
            getRewardStatus: async (address: string) => ({
              address,
              status: 'pending',
            }),
          },
        },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (db) await db.drop();
  }, 60_000);

  describe('GET /profile/:address', () => {
    it('merges the linked account data over the cached profile', async () => {
      expect(await get(`/profile/${alice}`)).toEqual({
        address: alice,
        public_name: 'alice.chain',
        profile: {
          fullname: 'Alice A.',
          bio: 'Linked bio',
          site: 'alice.example',
          avatarurl: '',
          username: null,
          prefered_aens_name: null,
          x_username: 'aliceonx',
          chain_name: 'alice.chain',
          chain_expires_at: null,
        },
      });
    });

    it('answers for an account it knows nothing about', async () => {
      expect(await get(`/profile/${stranger}`)).toMatchObject({
        address: stranger,
        public_name: stranger,
        profile: { bio: '', site: null, x_username: null },
      });
    });
  });

  describe('GET /profile?addresses=', () => {
    it('answers once per address, in the order asked, as the single route does', async () => {
      const asked = [carol, stranger, alice, carol, bob];

      const batch = await get(`/profile?addresses=${asked}`);

      expect(batch).toEqual(
        await Promise.all(
          [carol, stranger, alice, bob].map((address) =>
            get(`/profile/${address}`),
          ),
        ),
      );
    });
  });

  describe('GET /profile/feed', () => {
    it('lists the latest updated profiles first, with their account data', async () => {
      const feed = await get('/profile/feed');

      expect(names(feed.items)).toEqual([
        'bobby.chain',
        'alice.chain',
        'carol',
      ]);
      expect(feed.items[1].profile.bio).toBe('Linked bio');
      expect(feed.pagination).toEqual({ limit: 20, offset: 0, count: 3 });
    });

    it('pages', async () => {
      const feed = await get('/profile/feed?limit=1&offset=1');

      expect(names(feed.items)).toEqual(['alice.chain']);
      expect(feed.pagination).toEqual({ limit: 1, offset: 1, count: 1 });
      expect(await get('/profile/feed?offset=3')).toEqual({
        items: [],
        pagination: { limit: 20, offset: 3, count: 0 },
      });
    });

    it.each([
      ['limit=1000&offset=-5', { limit: 100, offset: 0, count: 3 }],
      ['limit=0', { limit: 1, offset: 0, count: 1 }],
    ])('bounds %s', async (query, pagination) => {
      expect((await get(`/profile/feed?${query}`)).pagination).toEqual(
        pagination,
      );
    });
  });

  describe('GET /profile/:address/rewards-progress', () => {
    it('sums up what the account sent, received and earned', async () => {
      expect(await get(`/profile/${alice}/rewards-progress`)).toEqual({
        address: alice,
        x_posting_reward: { address: alice, status: 'pending' },
        x_invite_reward: await get(`/profile/${alice}/x-invite-progress`),
        affiliation: {
          as_inviter: {
            total_invitations: 6,
            claimed_invitations: 2,
            revoked_invitations: 1,
            pending_invitations: 3,
            total_amount_ae: 20.75,
          },
          as_invitee: {
            total_received_invitations: 1,
            claimed_received_invitations: 1,
          },
        },
      });
    });

    it('is all zeros for an account without invitations', async () => {
      const { affiliation } = await get(
        `/profile/${stranger}/rewards-progress`,
      );

      expect(affiliation).toEqual({
        as_inviter: {
          total_invitations: 0,
          claimed_invitations: 0,
          revoked_invitations: 0,
          pending_invitations: 0,
          total_amount_ae: 0,
        },
        as_invitee: {
          total_received_invitations: 0,
          claimed_received_invitations: 0,
        },
      });
    });
  });

  it('GET /profile/:address/x-invite-progress counts the verified friends', async () => {
    expect(await get(`/profile/${alice}/x-invite-progress`)).toMatchObject({
      inviter_address: alice,
      verified_friends_count: 2,
      remaining_to_goal: 8,
      milestone_reward_status: 'not_started',
    });
  });
});
