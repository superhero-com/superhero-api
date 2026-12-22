import 'dotenv/config';
import { MemoryAccount } from '@aeternity/aepp-sdk';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { DataSource, Repository } from 'typeorm';
import { AeSdkService } from '@/ae/ae-sdk.service';
import { Invitation } from '@/affiliation/entities/invitation.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { ProfileXInviteChallenge } from '../entities/profile-x-invite-challenge.entity';
import { ProfileXInviteCredit } from '../entities/profile-x-invite-credit.entity';
import { ProfileXInviteMilestoneReward } from '../entities/profile-x-invite-milestone-reward.entity';
import { ProfileXInvite } from '../entities/profile-x-invite.entity';
import {
  PROFILE_X_INVITE_CHALLENGE_TTL_SECONDS,
  PROFILE_X_INVITE_MILESTONE_THRESHOLD,
} from '../profile.constants';
import { ProfileReadService } from '../services/profile-read.service';
import { ProfileSpendQueueService } from '../services/profile-spend-queue.service';
import { ProfileXInviteService } from '../services/profile-x-invite.service';
import { ProfileXPostingRewardService } from '../services/profile-x-posting-reward.service';
import { ProfileController } from './profile.controller';

// Fixed here, whatever the local .env says.
jest.mock('../profile.constants', () => ({
  ...jest.requireActual('../profile.constants'),
  PROFILE_REWARDS_DISABLED: true,
  PROFILE_X_INVITE_LINK_BASE_URL: 'https://superhero.test/join/',
}));

/**
 * The invite routes over HTTP, as a wallet uses them: ask for a challenge,
 * sign the message the server returned, submit. Real Postgres and real
 * signatures; nothing here pays out.
 */
const d = process.env.DB_HOST ? describe : describe.skip;

type Wallet = MemoryAccount;
type Proof = {
  challenge_nonce: string;
  challenge_expires_at: string;
  signature_hex: string;
};

d('X invites over HTTP (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;
  let alice: Wallet;
  let bob: Wallet;
  let carol: Wallet;
  let mallory: Wallet;

  const api = () => request(app.getHttpServer());

  async function challenge(
    wallet: Wallet,
    purpose: 'create' | 'bind',
    code?: string,
  ) {
    const response = await api()
      .post('/api/profile/x-invites/challenge')
      .send({ address: wallet.address, purpose, ...(code && { code }) })
      .expect(201);
    return response.body as {
      nonce: string;
      expires_at: number;
      message: string;
    };
  }

  async function prove(
    issued: { nonce: string; expires_at: number; message: string },
    signer: Wallet,
  ): Promise<Proof> {
    return {
      challenge_nonce: issued.nonce,
      challenge_expires_at: String(issued.expires_at),
      signature_hex: Buffer.from(
        await signer.signMessage(issued.message),
      ).toString('hex'),
    };
  }

  const submitCreate = (wallet: Wallet, proof: Proof) =>
    api()
      .post('/api/profile/x-invites')
      .send({ inviter_address: wallet.address, ...proof });

  const submitBind = (code: string, wallet: Wallet, proof: Proof) =>
    api()
      .post(`/api/profile/x-invites/${code}/bind`)
      .send({ invitee_address: wallet.address, ...proof });

  async function createInvite(wallet: Wallet): Promise<string> {
    const proof = await prove(await challenge(wallet, 'create'), wallet);
    const response = await submitCreate(wallet, proof).expect(201);
    return response.body.code;
  }

  async function bind(code: string, wallet: Wallet) {
    const proof = await prove(await challenge(wallet, 'bind', code), wallet);
    return submitBind(code, wallet, proof);
  }

  async function expectReply(
    reply: Promise<request.Response>,
    status: number,
    message?: string,
  ) {
    const response = await reply;
    expect({ status: response.status, message: response.body.message }).toEqual(
      { status, message: message ?? response.body.message },
    );
    return response;
  }

  const invites = () =>
    db.dataSource.getRepository(ProfileXInvite).find({ order: { id: 'ASC' } });

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [
        ProfileXInvite,
        ProfileXInviteChallenge,
        ProfileXInviteCredit,
        ProfileXInviteMilestoneReward,
      ],
      migrations: [],
    });
    await db.dataSource.synchronize();
    const repo = (entity: any) => ({
      provide: getRepositoryToken(entity),
      useValue: db.dataSource.getRepository(entity),
    });
    const module = await Test.createTestingModule({
      controllers: [ProfileController],
      providers: [
        ProfileXInviteService,
        repo(ProfileXInvite),
        repo(ProfileXInviteChallenge),
        repo(ProfileXInviteCredit),
        repo(ProfileXInviteMilestoneReward),
        { provide: DataSource, useValue: db.dataSource },
        { provide: getRepositoryToken(Invitation), useValue: {} },
        { provide: ProfileReadService, useValue: {} },
        { provide: ProfileXPostingRewardService, useValue: {} },
        { provide: AeSdkService, useValue: {} },
        { provide: ProfileSpendQueueService, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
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

  beforeEach(async () => {
    jest.restoreAllMocks();
    await db.dataSource.query(
      `TRUNCATE profile_x_invites, profile_x_invite_challenges,
         profile_x_invite_credits, profile_x_invite_milestone_rewards`,
    );
    [alice, bob, carol, mallory] = [1, 2, 3, 4].map(() =>
      MemoryAccount.generate(),
    );
  });

  describe('the happy path', () => {
    it('gives an inviter a fresh code for a signed challenge', async () => {
      const code = await createInvite(alice);

      expect(code).toMatch(/^[a-z0-9]{12}$/);
      expect(await invites()).toEqual([
        expect.objectContaining({
          code,
          inviter_address: alice.address,
          invitee_address: null,
          status: 'active',
        }),
      ]);
    });

    it('gives a link that carries the code', async () => {
      const proof = await prove(await challenge(alice, 'create'), alice);

      const { body } = await submitCreate(alice, proof).expect(201);

      expect(body.invite_link).toBe(
        `https://superhero.test/join?xInvite=${body.code}`,
      );
    });

    it('gives another code when someone takes the first one meanwhile', async () => {
      const save = Repository.prototype.save;
      let taken: string;
      jest
        .spyOn(Repository.prototype, 'save')
        .mockImplementation(async function (this: Repository<any>, ...args) {
          const { code } = args[0] as ProfileXInvite;
          if (code && !taken) {
            taken = code;
            await this.insert({ inviter_address: bob.address, code });
          }
          return save.apply(this, args);
        } as typeof save);

      const code = await createInvite(alice);

      expect(code).not.toBe(taken);
      expect(
        (await invites()).map((invite) => [
          invite.code,
          invite.inviter_address,
        ]),
      ).toEqual([
        [taken, bob.address],
        [code, alice.address],
      ]);
    });

    it('binds a friend who signs a bind challenge for that code', async () => {
      const code = await createInvite(alice);

      const response = await expectReply(bind(code, bob), 201);

      expect(response.body).toEqual({
        code,
        inviter_address: alice.address,
        invitee_address: bob.address,
        status: 'bound',
      });
      expect(await invites()).toEqual([
        expect.objectContaining({
          code,
          invitee_address: bob.address,
          status: 'bound',
          bound_at: expect.any(Date),
        }),
      ]);
    });

    it('answers a repeated bind by the same friend with the same binding', async () => {
      const code = await createInvite(alice);
      await expectReply(bind(code, bob), 201);

      const again = await expectReply(bind(code, bob), 201);
      expect(again.body).toMatchObject({ invitee_address: bob.address });
      expect(await invites()).toHaveLength(1);
    });

    it('accepts a challenge code in upper case, as a pasted link may carry it', async () => {
      const code = await createInvite(alice);
      const issued = await challenge(bob, 'bind', code);

      await submitBind(code.toUpperCase(), bob, await prove(issued, bob))
        .expect(201)
        .expect(({ body }) => expect(body.code).toBe(code));
    });
  });

  describe('challenge proofs', () => {
    it('honours a signed challenge once, even when replays race', async () => {
      const proof = await prove(await challenge(alice, 'create'), alice);

      const statuses = (
        await Promise.all(
          Array.from({ length: 6 }, () => submitCreate(alice, proof)),
        )
      ).map((response) => response.status);

      expect(statuses.sort()).toEqual([201, 400, 400, 400, 400, 400]);
      expect(await invites()).toHaveLength(1);
    });

    it("refuses another wallet's signature without burning the owner's challenge", async () => {
      const issued = await challenge(alice, 'create');

      await submitCreate(alice, await prove(issued, mallory))
        .expect(400)
        .expect(({ body }) =>
          expect(body.message).toBe('Invalid challenge signature'),
        );

      await submitCreate(alice, await prove(issued, alice)).expect(201);
    });

    it("refuses to let a wallet submit someone else's signed challenge as its own", async () => {
      const proof = await prove(await challenge(alice, 'create'), alice);

      await submitCreate(mallory, proof).expect(400);
      expect(await invites()).toEqual([]);
    });

    it('refuses a create challenge presented as a bind', async () => {
      const code = await createInvite(alice);
      const proof = await prove(await challenge(bob, 'create'), bob);

      await submitBind(code, bob, proof).expect(400);
      expect((await invites())[0].invitee_address).toBeNull();
    });

    it('refuses a bind challenge issued for another code', async () => {
      const first = await createInvite(alice);
      const second = await createInvite(carol);
      const proof = await prove(await challenge(bob, 'bind', first), bob);

      await submitBind(second, bob, proof)
        .expect(400)
        .expect(({ body }) =>
          expect(body.message).toBe('Challenge invite code mismatch'),
        );
    });

    it('refuses a proof whose expiry was moved, even by a millisecond', async () => {
      const issued = await challenge(alice, 'create');
      const proof = await prove(issued, alice);

      await submitCreate(alice, {
        ...proof,
        challenge_expires_at: String(issued.expires_at + 1),
      }).expect(400);
    });

    it('refuses a challenge once its time is up', async () => {
      const proof = await prove(await challenge(alice, 'create'), alice);
      const later =
        Date.now() + (PROFILE_X_INVITE_CHALLENGE_TTL_SECONDS + 1) * 1000;
      jest.spyOn(Date, 'now').mockReturnValue(later);

      await submitCreate(alice, proof)
        .expect(400)
        .expect(({ body }) =>
          expect(body.message).toBe('Challenge has expired'),
        );
    });

    it.each([
      ['a short signature', { signature_hex: 'ab'.repeat(63) }],
      ['a non-hex nonce', { challenge_nonce: 'z'.repeat(24) }],
      ['a non-numeric expiry', { challenge_expires_at: 'soon' }],
      ['an unknown field', { is_admin: true }],
    ])('rejects %s at the door', async (_label, override) => {
      const proof = await prove(await challenge(alice, 'create'), alice);

      await submitCreate(alice, { ...proof, ...override } as Proof).expect(400);
      expect(await invites()).toEqual([]);
    });
  });

  describe('who may bind what', () => {
    it("refuses an inviter's attempt to bind their own code", async () => {
      const code = await createInvite(alice);

      await expectReply(bind(code, alice), 400);
      expect((await invites())[0].invitee_address).toBeNull();
    });

    it('keeps a bound code for the friend who took it', async () => {
      const code = await createInvite(alice);
      await expectReply(bind(code, bob), 201);

      await expectReply(bind(code, carol), 400, 'Invite code already bound');
      expect((await invites())[0].invitee_address).toBe(bob.address);
    });

    it('keeps a friend on the first code they bound', async () => {
      const first = await createInvite(alice);
      const second = await createInvite(carol);
      await expectReply(bind(first, bob), 201);

      await expectReply(
        bind(second, bob),
        400,
        'Invitee already bound to another invite',
      );
    });

    it('rejects a code nobody issued', async () => {
      await expectReply(
        bind('abcdefabcdef', bob),
        400,
        'Invite code not found',
      );
    });

    it('gives a contested code to exactly one of two racing friends', async () => {
      const code = await createInvite(alice);
      const [bobProof, carolProof] = await Promise.all([
        challenge(bob, 'bind', code).then((issued) => prove(issued, bob)),
        challenge(carol, 'bind', code).then((issued) => prove(issued, carol)),
      ]);

      const statuses = (
        await Promise.all([
          submitBind(code, bob, bobProof),
          submitBind(code, carol, carolProof),
        ])
      ).map((response) => response.status);

      expect(statuses.sort()).toEqual([201, 400]);
      const [invite] = await invites();
      expect([bob.address, carol.address]).toContain(invite.invitee_address);
    });

    it('binds a friend racing for two codes to exactly one, and says why the other failed', async () => {
      const first = await createInvite(alice);
      const second = await createInvite(carol);
      const [firstProof, secondProof] = await Promise.all([
        challenge(bob, 'bind', first).then((issued) => prove(issued, bob)),
        challenge(bob, 'bind', second).then((issued) => prove(issued, bob)),
      ]);

      // Each bind locks only its own code's row, so hold both writes until
      // both have looked for an earlier binding of this friend.
      const save = Repository.prototype.save;
      let waiting = 0;
      let release: (overlapped: boolean) => void;
      const overlap = new Promise<boolean>((resolve) => (release = resolve));
      // Serialised binds would pass every other assertion below, so the test
      // checks `overlap` too.
      const timer = setTimeout(() => release(false), 3000);
      jest
        .spyOn(Repository.prototype, 'save')
        .mockImplementation(async function (this: Repository<any>, ...args) {
          if ((args[0] as ProfileXInvite)?.status === 'bound') {
            if (++waiting === 2) release(true);
            await overlap;
          }
          return save.apply(this, args);
        } as typeof save);

      const responses = await Promise.all([
        submitBind(first, bob, firstProof),
        submitBind(second, bob, secondProof),
      ]);
      clearTimeout(timer);

      expect(await overlap).toBe(true);
      expect(responses.map((response) => response.status).sort()).toEqual([
        201, 400,
      ]);
      expect(
        responses.find((response) => response.status === 400).body.message,
      ).toBe('Invitee already bound to another invite');
      expect(
        (await invites()).filter(
          (invite) => invite.invitee_address === bob.address,
        ),
      ).toHaveLength(1);
    });
  });

  it('reports the credits and reward an inviter has', async () => {
    await db.dataSource.getRepository(ProfileXInviteCredit).insert(
      [bob, carol].map((friend) => ({
        inviter_address: alice.address,
        invitee_address: friend.address,
        invite_code: 'abcdefabcdef',
      })),
    );
    await db.dataSource.getRepository(ProfileXInviteMilestoneReward).insert({
      inviter_address: alice.address,
      threshold: PROFILE_X_INVITE_MILESTONE_THRESHOLD,
      status: 'paid',
      tx_hash: 'th_reward',
    });

    const { body } = await api()
      .get(`/api/profile/${alice.address}/x-invite-progress`)
      .expect(200);

    expect(body).toEqual({
      inviter_address: alice.address,
      verified_friends_count: 2,
      goal: PROFILE_X_INVITE_MILESTONE_THRESHOLD,
      remaining_to_goal: PROFILE_X_INVITE_MILESTONE_THRESHOLD - 2,
      milestone_reward_status: 'paid',
      milestone_reward_tx_hash: 'th_reward',
    });
  });

  it('gives an inviter no credit for a verified friend while rewards are off', async () => {
    const code = await createInvite(alice);
    await expectReply(bind(code, bob), 201);

    await app.get(ProfileXInviteService).processInviteeXVerified(bob.address);

    await api()
      .get(`/api/profile/${alice.address}/x-invite-progress`)
      .expect(200)
      .expect(({ body }) =>
        expect(body).toMatchObject({
          inviter_address: alice.address,
          verified_friends_count: 0,
          milestone_reward_status: 'not_started',
        }),
      );
  });
});
