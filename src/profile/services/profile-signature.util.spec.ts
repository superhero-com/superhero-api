import { encode, Encoding, MemoryAccount } from '@aeternity/aepp-sdk';
import { verifyAeAddressSignature } from './profile-signature.util';

// Every signed write (chain-name claims, invites, device and feed sessions,
// profile media, Shorts) trusts this one check, so these specs sign with real
// wallets instead of mocking it.

// Seeded, so a failing case can be replayed.
function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = 'abcXYZ019 _-:\n{}"ü€😀';

function randomMessage(random: () => number): string {
  const chars = Array.from(ALPHABET);
  const length = 1 + Math.floor(random() * 120);
  let message = '';
  for (let i = 0; i < length; i += 1) {
    message += chars[Math.floor(random() * chars.length)];
  }
  return message;
}

async function signHex(account: MemoryAccount, message: string) {
  return Buffer.from(await account.signMessage(message)).toString('hex');
}

describe('verifyAeAddressSignature', () => {
  const alice = MemoryAccount.generate();
  const bob = MemoryAccount.generate();
  const message = [
    'Superhero invite challenge',
    `address:${alice.address}`,
    'nonce:4f1c2a',
    'expires:1767225600000',
  ].join('\n');

  describe('accepts a wallet signature of the exact message', () => {
    it('as lowercase hex', async () => {
      const signature = await signHex(alice, message);

      expect(verifyAeAddressSignature(alice.address, message, signature)).toBe(
        true,
      );
    });

    it('as uppercase hex', async () => {
      const signature = (await signHex(alice, message)).toUpperCase();

      expect(verifyAeAddressSignature(alice.address, message, signature)).toBe(
        true,
      );
    });

    it('as an sg_ string', async () => {
      const signature = encode(
        await alice.signMessage(message),
        Encoding.Signature,
      );

      expect(verifyAeAddressSignature(alice.address, message, signature)).toBe(
        true,
      );
    });

    it('for multi-byte UTF-8 text', async () => {
      const text = 'Grüße 😀 — 名前';
      const signature = await signHex(alice, text);

      expect(verifyAeAddressSignature(alice.address, text, signature)).toBe(
        true,
      );
    });
  });

  describe('rejects', () => {
    let signature: string;

    beforeAll(async () => {
      signature = await signHex(alice, message);
    });

    it('a valid signature presented for another address', () => {
      expect(verifyAeAddressSignature(bob.address, message, signature)).toBe(
        false,
      );
    });

    it('the other wallet signing the same message', async () => {
      const forged = await signHex(bob, message);

      expect(verifyAeAddressSignature(alice.address, message, forged)).toBe(
        false,
      );
    });

    it.each([
      ['a trailing newline', `${message}\n`],
      ['a different nonce', message.replace('4f1c2a', '4f1c2b')],
      ['a different expiry', message.replace('1767225600000', '1767225600001')],
      ['changed letter case', message.toUpperCase()],
      ['an empty message', ''],
    ])('the same signature over %s', (_label, otherMessage) => {
      expect(
        verifyAeAddressSignature(alice.address, otherMessage, signature),
      ).toBe(false);
    });

    it('a signature made with the raw-bytes API instead of the message prefix', async () => {
      // signMessage hashes a prefixed message; a bare `sign` over the same text
      // must not pass, or any transaction-style signature would double as one.
      const raw = Buffer.from(
        await alice.unsafeSign(Buffer.from(message, 'utf8')),
      ).toString('hex');

      expect(verifyAeAddressSignature(alice.address, message, raw)).toBe(false);
    });

    it.each([
      ['empty', ''],
      ['one byte short', () => signature.slice(0, -2)],
      ['one byte long', () => `${signature}00`],
      ['all zeroes', '0'.repeat(128)],
      ['not hex', 'z'.repeat(128)],
      ['an sg_ string with a broken checksum', 'sg_1111111111111111111111'],
      ['an sg_ prefix only', 'sg_'],
      ['another prefix', () => `th_${signature}`],
    ])('a signature that is %s', (_label, value) => {
      const candidate = typeof value === 'function' ? value() : value;

      expect(verifyAeAddressSignature(alice.address, message, candidate)).toBe(
        false,
      );
    });

    it.each([
      ['empty', ''],
      [
        'not an account address',
        'ct_2A9A8vXrX3tQzN5xW1TfFjBgfDkJtN2gQq7mB7cDgY7xT2R9s',
      ],
      [
        'an address with a broken checksum',
        () =>
          alice.address.slice(0, -1) +
          (alice.address.endsWith('1') ? '2' : '1'),
      ],
      ['garbage', 'ak_not-base58!'],
    ])('an address that is %s, without throwing', (_label, value) => {
      const address = typeof value === 'function' ? value() : value;

      expect(() =>
        verifyAeAddressSignature(address, message, signature),
      ).not.toThrow();
      expect(verifyAeAddressSignature(address, message, signature)).toBe(false);
    });

    it.each([null, undefined, 42, {}])(
      'a %p signature without throwing',
      (value) => {
        expect(
          verifyAeAddressSignature(alice.address, message, value as any),
        ).toBe(false);
      },
    );
  });

  describe('properties over random messages and keys', () => {
    const CASES = 10;

    it('round-trips: whatever a wallet signs verifies for that wallet only', async () => {
      const random = prng(0x5eed);
      for (let i = 0; i < CASES; i += 1) {
        const signer = MemoryAccount.generate();
        const other = MemoryAccount.generate();
        const text = randomMessage(random);
        const signature = await signHex(signer, text);

        expect(verifyAeAddressSignature(signer.address, text, signature)).toBe(
          true,
        );
        expect(verifyAeAddressSignature(other.address, text, signature)).toBe(
          false,
        );
      }
    });

    it('rejects any single flipped bit in the signature', async () => {
      const random = prng(0xb175);
      for (let i = 0; i < CASES; i += 1) {
        const text = randomMessage(random);
        const bytes = Buffer.from(await alice.signMessage(text));
        const bit = Math.floor(random() * bytes.length * 8);
        bytes[bit >> 3] ^= 1 << (bit & 7);

        expect(
          verifyAeAddressSignature(alice.address, text, bytes.toString('hex')),
        ).toBe(false);
      }
    });

    it('rejects the signature once any one character of the message changes', async () => {
      const random = prng(0x7e57);
      for (let i = 0; i < CASES; i += 1) {
        const chars = Array.from(randomMessage(random));
        const signature = await signHex(alice, chars.join(''));
        const at = Math.floor(random() * chars.length);
        chars[at] = chars[at] === 'a' ? 'b' : 'a';

        expect(
          verifyAeAddressSignature(alice.address, chars.join(''), signature),
        ).toBe(false);
      }
    });
  });
});
