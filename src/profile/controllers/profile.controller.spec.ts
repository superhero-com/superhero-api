import { encode, Encoding } from '@aeternity/aepp-sdk';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { Invitation } from '@/affiliation/entities/invitation.entity';
import { ProfileReadService } from '../services/profile-read.service';
import { ProfileXInviteService } from '../services/profile-x-invite.service';
import { ProfileXPostingRewardService } from '../services/profile-x-posting-reward.service';
import { ProfileController } from './profile.controller';

const account = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.AccountAddress);
const alice = account(1);
const bob = account(2);

// What the routes accept. What they answer: profile.controller.integration.spec.ts;
// the invite routes: profile-x-invite.integration.spec.ts.
describe('ProfileController requests', () => {
  let app: INestApplication;
  const profiles = {
    getProfilesByAddresses: jest.fn(async (addresses: string[]) => addresses),
    getProfileFeed: jest.fn(async (limit: number, offset: number) => ({
      limit,
      offset,
    })),
  };
  const get = (path: string) => request(app.getHttpServer()).get(path);

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ProfileController],
      providers: [
        { provide: ProfileReadService, useValue: profiles },
        { provide: ProfileXInviteService, useValue: {} },
        { provide: ProfileXPostingRewardService, useValue: {} },
        { provide: getRepositoryToken(Invitation), useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  describe('GET /profile?addresses=', () => {
    it('takes a comma-separated list, ignoring blanks', async () => {
      const { body } = await get(
        `/profile?addresses=${alice},%20${bob}%20,,`,
      ).expect(200);

      expect(body).toEqual([alice, bob]);
    });

    it('takes no addresses at all', async () => {
      expect((await get('/profile').expect(200)).body).toEqual([]);
    });

    it('takes up to 100 addresses', async () => {
      const addresses = Array.from({ length: 101 }, (_, id) => account(id));

      const { body } = await get(
        `/profile?addresses=${addresses.slice(1)}`,
      ).expect(200);
      expect(body).toHaveLength(100);

      const refused = await get(`/profile?addresses=${addresses}`).expect(400);
      expect(refused.body.message).toBe(
        'addresses must contain at most 100 entries',
      );
    });

    it('names the address it refuses', async () => {
      const { body } = await get(`/profile?addresses=${alice},ak_nope`).expect(
        400,
      );

      expect(body.message).toBe(
        'addresses contains invalid account address ak_nope',
      );
    });
  });

  describe('GET /profile/feed', () => {
    it.each([
      ['', { limit: 20, offset: 0 }],
      ['?limit=5&offset=10', { limit: 5, offset: 10 }],
    ])('reads the page from "%s"', async (query, page) => {
      expect((await get(`/profile/feed${query}`).expect(200)).body).toEqual(
        page,
      );
    });

    it('refuses a page that is not a number', async () => {
      await get('/profile/feed?limit=all').expect(400);
      await get('/profile/feed?offset=none').expect(400);
    });
  });

  it.each(['', '/rewards-progress', '/x-invite-progress'])(
    'GET /profile/:address%s refuses anything but an account address',
    async (route) => {
      await get(`/profile/ak_nope${route}`).expect(400);
      await get(`/profile/${alice.replace('ak_', 'ct_')}${route}`).expect(400);
    },
  );
});
