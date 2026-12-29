import {
  buildTx,
  encode,
  Encoding,
  MemoryAccount,
  Tag,
} from '@aeternity/aepp-sdk';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import {
  parseSignedPayment,
  paidPostId,
  Payment,
  paymentPayload,
  paymentProblem,
} from './scheduled-posts-payment';
import { ScheduledPostsVault } from './scheduled-posts-vault';
import { scheduledPostsConfig } from './scheduled-posts.config';
import { ScheduledPostsGate } from './scheduled-posts.controller';
import { costCeiling } from './scheduled-posts.service';

const ID = '0b0f7f0e-8f0c-4c1e-9a51-3a5f2f1f8c11';
const OTHER_ID = '1b0f7f0e-8f0c-4c1e-9a51-3a5f2f1f8c11';
const SEED = '11'.repeat(32);
const KEY = 'ab'.repeat(32);

describe('scheduled posts configuration', () => {
  const env = {
    PROFILE_MEDIA_ENABLED: 'true',
    SCHEDULED_POSTS_PRIVATE_KEY: SEED,
    SCHEDULED_POSTS_ENCRYPTION_KEYS: `k2:${KEY},k1:${'cd'.repeat(32)}`,
  };
  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => log.mockRestore());

  it('is on with both keys, and the first key encrypts', () => {
    const config = scheduledPostsConfig(env);
    expect(config.enabled).toBe(true);
    expect(config.paused).toBe(false);
    expect(config.keys.map(({ id }) => id)).toEqual(['k2', 'k1']);
    expect(config.maxExtra).toBe(20_000_000_000_000_000n);
  });

  it.each(['SCHEDULED_POSTS_PRIVATE_KEY', 'SCHEDULED_POSTS_ENCRYPTION_KEYS'])(
    'is off without %s',
    (name) => {
      expect(scheduledPostsConfig({ ...env, [name]: ' ' }).enabled).toBe(false);
      expect(log).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['PROFILE_MEDIA_ENABLED', 'false'],
    ['SCHEDULED_POSTS_PRIVATE_KEY', 'secret-typo'],
    ['SCHEDULED_POSTS_ENCRYPTION_KEYS', 'k1:secret-typo'],
    ['SCHEDULED_POSTS_ENCRYPTION_KEYS', `k1:${KEY},k1:${KEY}`],
    ['SCHEDULED_POSTS_MAX_EXTRA_AE', '-1'],
  ])(
    'is off and says why without the value when %s is wrong',
    (name, value) => {
      expect(scheduledPostsConfig({ ...env, [name]: value }).enabled).toBe(
        false,
      );
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toContain(name);
      expect(log.mock.calls[0][0]).not.toContain('secret-typo');
      expect(log.mock.calls[0][0]).not.toContain(KEY);
    },
  );

  it('refuses requests while it is off', async () => {
    const rate = jest.fn();
    const gate = new ScheduledPostsGate(
      { rate } as any,
      { enabled: false } as any,
    );
    await expect(gate.canActivate({} as any)).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(rate).not.toHaveBeenCalled();
  });
});

describe('ScheduledPostsVault', () => {
  const key = (id: string, byte: number) => ({
    id,
    key: new Uint8Array(32).fill(byte),
  });
  const value = new Uint8Array(64).fill(9);
  const vault = new ScheduledPostsVault([key('k1', 1)]);

  it('opens what it sealed and never repeats a nonce', () => {
    const first = vault.seal('signature', ID, 'ak_a', value);
    const second = vault.seal('signature', ID, 'ak_a', value);
    expect(first.data.includes(Buffer.from(value))).toBe(false);
    expect(first.data.subarray(0, 12)).not.toEqual(second.data.subarray(0, 12));
    expect(Buffer.from(vault.open('signature', ID, 'ak_a', first))).toEqual(
      Buffer.from(value),
    );
  });

  it('does not open a value for another record, author or purpose', () => {
    const sealed = vault.seal('signature', ID, 'ak_a', value);
    expect(() => vault.open('signature', OTHER_ID, 'ak_a', sealed)).toThrow();
    expect(() => vault.open('signature', ID, 'ak_b', sealed)).toThrow();
    expect(() => vault.open('transaction', ID, 'ak_a', sealed)).toThrow();
    const altered = Buffer.from(sealed.data);
    altered[20] ^= 1;
    expect(() =>
      vault.open('signature', ID, 'ak_a', { ...sealed, data: altered }),
    ).toThrow();
  });

  it('still opens old values after a new key was put first', () => {
    const sealed = vault.seal('signature', ID, 'ak_a', value);
    const rotated = new ScheduledPostsVault([key('k2', 2), key('k1', 1)]);
    expect(rotated.open('signature', ID, 'ak_a', sealed)).toHaveLength(64);
    expect(rotated.seal('signature', ID, 'ak_a', value).keyId).toBe('k2');
    const without = new ScheduledPostsVault([key('k2', 2)]);
    expect(() => without.open('signature', ID, 'ak_a', sealed)).toThrow(
      'not configured',
    );
  });
});

describe('payments', () => {
  const post = { id: ID, author: 'ak_author', amount: '100' };
  const good: Payment = {
    type: 'SpendTx',
    sender: 'ak_author',
    recipient: 'ak_account',
    amount: 100n,
    payload: paymentPayload(ID),
  };

  it('accepts the quoted amount or more', () => {
    expect(paymentProblem(good, post, 'ak_account')).toBeUndefined();
    expect(
      paymentProblem({ ...good, amount: 101n }, post, 'ak_account'),
    ).toBeUndefined();
  });

  it.each<[string, Partial<Payment>]>([
    ['too_small', { amount: 99n }],
    ['wrong_sender', { sender: 'ak_other' }],
    ['wrong_recipient', { recipient: 'ak_other' }],
    ['wrong_post', { payload: paymentPayload(OTHER_ID) }],
    ['wrong_post', { payload: '' }],
    ['not_a_payment', { type: 'ContractCallTx' }],
  ])('refuses %s', (problem, change) => {
    expect(paymentProblem({ ...good, ...change }, post, 'ak_account')).toBe(
      problem,
    );
  });

  it('reads the post id only from an exact payload', () => {
    expect(paidPostId(paymentPayload(ID))).toBe(ID);
    for (const wrong of [ID, `${paymentPayload(ID)} `, 'superhero-schedule:1'])
      expect(paidPostId(wrong)).toBeUndefined();
  });

  it('reads a signed payment and refuses a forged one', async () => {
    const [author, other, account] = [1, 2, 3].map(() =>
      MemoryAccount.generate(),
    );
    const tx = buildTx({
      tag: Tag.SpendTx,
      senderId: author.address,
      recipientId: account.address,
      amount: 100,
      nonce: 1,
      ttl: 40,
      payload: encode(Buffer.from(paymentPayload(ID)), Encoding.Bytearray),
    });
    const sign = (signer: MemoryAccount, networkId = 'ae_mainnet') =>
      signer.signTransaction(tx, { networkId });
    expect(parseSignedPayment(await sign(author), 'ae_mainnet')).toMatchObject({
      type: 'SpendTx',
      sender: author.address,
      recipient: account.address,
      amount: 100n,
      ttl: 40,
      payload: paymentPayload(ID),
      hash: expect.stringMatching(/^th_/),
    });
    expect(parseSignedPayment(await sign(other), 'ae_mainnet')).toBeUndefined();
    expect(
      parseSignedPayment(await sign(author, 'ae_uat'), 'ae_mainnet'),
    ).toBeUndefined();
    expect(parseSignedPayment(tx, 'ae_mainnet')).toBeUndefined();
    expect(parseSignedPayment('tx_nonsense', 'ae_mainnet')).toBeUndefined();
  });
});

describe('costCeiling', () => {
  it('allows the fixed extra, or double a fee larger than it', () => {
    expect(costCeiling(5n, 20n)).toBe(25n);
    expect(costCeiling(30n, 20n)).toBe(60n);
  });
});
