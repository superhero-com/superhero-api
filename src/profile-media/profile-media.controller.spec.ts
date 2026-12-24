import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { Test } from '@nestjs/testing';
import { ProfileMediaAuth } from './profile-media-auth.service';
import {
  PROFILE_MEDIA_CONFIG,
  profileMediaConfig,
} from './profile-media.config';
import {
  ProfileMediaController,
  ProfileMediaGate,
} from './profile-media.controller';

describe('ProfileMediaGate', () => {
  afterEach(() => jest.restoreAllMocks());

  it('starts with the standard proxy hop count when profile media is disabled', async () => {
    jest.replaceProperty(process, 'env', { TRUST_PROXY: '1' });
    const rate = jest.fn();
    const module = await Test.createTestingModule({
      providers: [
        ProfileMediaGate,
        { provide: PROFILE_MEDIA_CONFIG, useFactory: profileMediaConfig },
        { provide: ProfileMediaAuth, useValue: { rate } },
      ],
    }).compile();
    try {
      const gate = module.get(ProfileMediaGate);
      await expect(
        gate.canActivate(new ExecutionContextHost([])),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(rate).not.toHaveBeenCalled();
    } finally {
      await module.close();
    }
  });
});

describe('ProfileMediaController uploads', () => {
  const HOUR = 3600;
  const DAY = 24 * HOUR;
  let counts: Map<string, number>;
  let now: number;
  let controller: ProfileMediaController;

  beforeEach(() => {
    counts = new Map();
    now = 0;
    // The same fixed windows as ProfileMediaAuth.rate, without its table.
    const rate = async (key: string, limit: number, seconds: number) => {
      const bucket = `${key}:${Math.floor(now / seconds)}`;
      const count = counts.get(bucket) ?? 0;
      if (count >= limit) throw new HttpException(key, 429);
      counts.set(bucket, count + 1);
    };
    controller = new ProfileMediaController(
      {} as any,
      {} as any,
      { rate } as any,
      { create: async () => ({ id: 'upload' }) } as any,
      {} as any,
      { postUploadsPerDay: 100 } as any,
    );
  });

  /** Whether one upload was let through. */
  const upload = (role: 'avatar' | 'cover' | 'post', wallet: string) =>
    controller.upload({ imageAddress: wallet } as any, { role } as any).then(
      () => true,
      (error) => {
        expect(error.getStatus()).toBe(429);
        return false;
      },
    );

  /** How many of `tries` were, at 10 an hour from the start of the day. */
  const uploads = async (
    role: 'avatar' | 'cover' | 'post',
    tries: number,
    wallet: (index: number) => string,
  ) => {
    let accepted = 0;
    for (let index = 0; index < tries; index++) {
      now = Math.floor(index / 10) * HOUR;
      if (await upload(role, wallet(index))) accepted++;
    }
    return accepted;
  };
  const same = () => 'ak_one';
  const each = (index: number) => `ak_${index}`;

  it('counts post images apart from avatars and covers', async () => {
    expect(await uploads('post', 120, each)).toBe(100);
    expect(await uploads('avatar', 60, each)).toBe(60);
    expect(await uploads('cover', 60, each)).toBe(40);
  });

  it.each(['post', 'avatar'] as const)(
    'keeps most of the day for other wallets, and starts again the next: %s',
    async (role) => {
      expect(await uploads(role, 60, same)).toBe(40);
      expect(await uploads(role, 80, each)).toBe(60);
      now = DAY - 1;
      expect(await upload(role, 'ak_one')).toBe(false);
      expect(await upload(role, 'ak_new')).toBe(false);
      now = DAY;
      expect(await upload(role, 'ak_one')).toBe(true);
      expect(await upload(role, 'ak_new')).toBe(true);
    },
  );

  it('limits a wallet to 12 avatars an hour', async () => {
    let accepted = 0;
    for (let index = 0; index < 20; index++)
      if (await upload('avatar', 'ak_one')) accepted++;
    expect(accepted).toBe(12);
  });
});
