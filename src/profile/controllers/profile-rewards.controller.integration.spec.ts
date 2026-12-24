import 'dotenv/config';
import { encode, Encoding, MemoryAccount } from '@aeternity/aepp-sdk';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AeSdkService } from '@/ae/ae-sdk.service';
import { RateLimitGuard } from '@/api-core/guards/rate-limit.guard';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { ProfileXInviteChallenge } from '../entities/profile-x-invite-challenge.entity';
import { ProfileXInviteCredit } from '../entities/profile-x-invite-credit.entity';
import { ProfileXInviteMilestoneReward } from '../entities/profile-x-invite-milestone-reward.entity';
import { ProfileXInvite } from '../entities/profile-x-invite.entity';
import { PROFILE_X_INVITE_CHALLENGE_TTL_SECONDS } from '../profile.constants';
import { ProfileSpendQueueService } from '../services/profile-spend-queue.service';
import { ProfileXInviteService } from '../services/profile-x-invite.service';
import { ProfileXPostingRewardService } from '../services/profile-x-posting-reward.service';
import { ProfileXRewardHistoryService } from '../services/profile-x-reward-history.service';
import { ProfileRewardsController } from './profile-rewards.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const ENTITIES = [
  ProfileXInvite,
  ProfileXInviteChallenge,
  ProfileXInviteCredit,
  ProfileXInviteMilestoneReward,
];

/** Real signatures and challenges; only the reward pipeline is a stand-in. */
d('X rewards over HTTP (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;
  let alice: MemoryAccount;
  let mallory: MemoryAccount;
  const rewards = {
    getRewardStatus: jest.fn(),
    refreshInBackgroundIfDue: jest.fn(),
    requestManualRecheck: jest.fn(),
    getOrCreateReferralLink: jest.fn(),
  };
  const getHistory = jest.fn();

  const api = () => request(app.getHttpServer());
  const challenge = async (wallet: MemoryAccount) =>
    (
      await api()
        .post('/profile/x-posting-reward/recheck-challenge')
        .send({ address: wallet.address })
        .expect(201)
    ).body as { nonce: string; expires_at: number; message: string };
  const prove = async (
    issued: { nonce: string; expires_at: number; message: string },
    signer: MemoryAccount,
  ) => ({
    challenge_nonce: issued.nonce,
    challenge_expires_at: String(issued.expires_at),
    signature_hex: Buffer.from(
      await signer.signMessage(issued.message),
    ).toString('hex'),
  });

  beforeAll(async () => {
    db = await createIsolatedDatabase({ entities: ENTITIES, migrations: [] });
    await db.dataSource.synchronize();
    const module = await Test.createTestingModule({
      controllers: [ProfileRewardsController],
      providers: [
        ProfileXInviteService,
        ...ENTITIES.map((entity) => ({
          provide: getRepositoryToken(entity),
          useValue: db.dataSource.getRepository(entity as any),
        })),
        { provide: DataSource, useValue: db.dataSource },
        { provide: AeSdkService, useValue: {} },
        { provide: ProfileSpendQueueService, useValue: {} },
        { provide: ProfileXPostingRewardService, useValue: rewards },
        { provide: ProfileXRewardHistoryService, useValue: { getHistory } },
      ],
    })
      .overrideGuard(RateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication({ logger: false });
    // As main.ts configures it.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (db) await db.drop();
  }, 60_000);

  beforeEach(() => {
    jest.restoreAllMocks();
    [alice, mallory] = [MemoryAccount.generate(), MemoryAccount.generate()];
    rewards.getRewardStatus.mockReset().mockResolvedValue({ status: 'paid' });
    rewards.refreshInBackgroundIfDue.mockReset().mockResolvedValue(undefined);
    rewards.requestManualRecheck
      .mockReset()
      .mockResolvedValue({ status: 'pending' });
    rewards.getOrCreateReferralLink
      .mockReset()
      .mockResolvedValue({ code: 'abc123def456' });
    getHistory.mockReset().mockResolvedValue({ items: [], truncated: false });
  });

  describe('reading the status', () => {
    it('starts a check without waiting for it', async () => {
      rewards.refreshInBackgroundIfDue.mockReturnValue(new Promise(() => {}));

      const { body } = await api()
        .get(`/profile/${alice.address}/x-posting-reward`)
        .expect(200);

      expect(body).toEqual({ status: 'paid' });
      expect(rewards.getRewardStatus).toHaveBeenCalledWith(alice.address);
      expect(rewards.refreshInBackgroundIfDue).toHaveBeenCalledWith(
        alice.address,
      );
    });

    it('works when that check fails', async () => {
      rewards.refreshInBackgroundIfDue.mockRejectedValue(new Error('X down'));

      await api().get(`/profile/${alice.address}/x-posting-reward`).expect(200);
    });
  });

  it('reads the history without starting a check', async () => {
    const { body } = await api()
      .get(`/profile/${alice.address}/x-posting-reward/history`)
      .expect(200);

    expect(body).toEqual({ items: [], truncated: false });
    expect(getHistory).toHaveBeenCalledWith(alice.address);
    expect(rewards.refreshInBackgroundIfDue).not.toHaveBeenCalled();
  });

  it.each(['x-posting-reward', 'x-posting-reward/history'])(
    'refuses %s of something that is not an address',
    async (path) => {
      await api().get(`/profile/ak_nobody/${path}`).expect(400);

      expect(rewards.refreshInBackgroundIfDue).not.toHaveBeenCalled();
    },
  );

  describe.each([
    [
      'a recheck',
      'x-posting-reward/recheck',
      rewards.requestManualRecheck,
      { status: 'pending' },
    ],
    [
      'a referral link',
      'x-reward/referral-link',
      rewards.getOrCreateReferralLink,
      { code: 'abc123def456' },
    ],
  ])('%s', (_label, path, action, result) => {
    const submit = (wallet: MemoryAccount, proof: object) =>
      api().post(`/profile/${wallet.address}/${path}`).send(proof);

    it('is given to the wallet that signed the challenge, once', async () => {
      const proof = await prove(await challenge(alice), alice);

      const { body } = await submit(alice, proof).expect(201);
      await submit(alice, proof).expect(400);

      expect(body).toEqual(result);
      expect(action.mock.calls).toEqual([[alice.address]]);
    });

    it('accepts a signature in the sg_ form wallets show', async () => {
      const issued = await challenge(alice);
      const proof = await prove(issued, alice);

      await submit(alice, {
        ...proof,
        signature_hex: encode(
          Buffer.from(proof.signature_hex, 'hex'),
          Encoding.Signature,
        ),
      }).expect(201);
    });

    it('is refused to anyone else', async () => {
      const issued = await challenge(alice);

      await submit(alice, await prove(issued, mallory)).expect(400);
      await submit(mallory, await prove(issued, alice)).expect(400);
      await submit(mallory, await prove(issued, mallory)).expect(400);

      expect(action).not.toHaveBeenCalled();
    });

    it('is refused once the challenge has expired', async () => {
      const proof = await prove(await challenge(alice), alice);
      const later =
        Date.now() + (PROFILE_X_INVITE_CHALLENGE_TTL_SECONDS + 1) * 1000;
      jest.spyOn(Date, 'now').mockReturnValue(later);

      await submit(alice, proof).expect(400);

      expect(action).not.toHaveBeenCalled();
    });

    it('is refused without a proof', async () => {
      await submit(alice, {}).expect(400);

      expect(action).not.toHaveBeenCalled();
    });
  });
});
