import {
  clientKey,
  ProfileChainNameIpLimiter,
} from './profile-chain-name-ip-limiter';

const T0 = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const IP = '203.0.113.7';

describe('ProfileChainNameIpLimiter', () => {
  it('refuses a wallet past the limit and keeps other IPs apart', () => {
    const limiter = new ProfileChainNameIpLimiter(2);

    expect(limiter.reserve(IP, 'ak_a', T0)).not.toBeNull();
    expect(limiter.reserve(IP, 'ak_b', T0)).not.toBeNull();
    expect(limiter.hasRoom(IP, T0)).toBe(false);
    expect(limiter.reserve(IP, 'ak_c', T0)).toBeNull();

    expect(limiter.hasRoom('198.51.100.1', T0)).toBe(true);
    expect(limiter.reserve('198.51.100.1', 'ak_c', T0)).not.toBeNull();
  });

  it('lets a wallet that holds a slot retry at the limit', () => {
    const limiter = new ProfileChainNameIpLimiter(2);
    limiter.reserve(IP, 'ak_a', T0);
    limiter.reserve(IP, 'ak_b', T0);

    const retry = limiter.reserve(IP, 'ak_a', T0 + 1);

    expect(retry).not.toBeNull();
    retry!();
    // The failed retry must not free the slot of the accepted claim.
    expect(limiter.reserve(IP, 'ak_c', T0 + 2)).toBeNull();
  });

  it('keeps a slot while any request for the wallet still holds it', () => {
    const limiter = new ProfileChainNameIpLimiter(1);
    const first = limiter.reserve(IP, 'ak_a', T0);
    const second = limiter.reserve(IP, 'ak_a', T0);

    first!();
    first!();
    expect(limiter.reserve(IP, 'ak_b', T0)).toBeNull();

    second!();
    expect(limiter.reserve(IP, 'ak_b', T0)).not.toBeNull();
  });

  it('gives a released slot to the next wallet', () => {
    const limiter = new ProfileChainNameIpLimiter(1);
    const release = limiter.reserve(IP, 'ak_a', T0);

    release!();

    expect(limiter.hasRoom(IP, T0)).toBe(true);
    expect(limiter.reserve(IP, 'ak_b', T0)).not.toBeNull();
  });

  it('frees a slot 24 hours after it was taken', () => {
    const limiter = new ProfileChainNameIpLimiter(1);
    limiter.reserve(IP, 'ak_a', T0);

    expect(limiter.reserve(IP, 'ak_b', T0 + DAY_MS - 1)).toBeNull();
    expect(limiter.reserve(IP, 'ak_b', T0 + DAY_MS)).not.toBeNull();
  });

  it('never refuses when the limit is 0', () => {
    const limiter = new ProfileChainNameIpLimiter(0);
    for (let i = 0; i < 50; i++) {
      expect(limiter.reserve(IP, `ak_${i}`, T0)).not.toBeNull();
    }
    expect(limiter.hasRoom(IP, T0)).toBe(true);
  });

  it('shares one limit across a /64 and across IPv4-mapped forms', () => {
    const limiter = new ProfileChainNameIpLimiter(1);
    limiter.reserve('2001:db8:1:2::1', 'ak_a', T0);
    limiter.reserve('::ffff:203.0.113.7', 'ak_b', T0);

    expect(limiter.hasRoom('2001:db8:1:2:ffff:ffff:ffff:ffff', T0)).toBe(false);
    expect(limiter.hasRoom('2001:db8:1:3::1', T0)).toBe(true);
    expect(limiter.hasRoom(IP, T0)).toBe(false);
  });

  it('drops expired clients that never come back', () => {
    const limiter = new ProfileChainNameIpLimiter(1);
    limiter.reserve('198.51.100.1', 'ak_a', T0);

    limiter.reserve(IP, 'ak_b', T0 + DAY_MS);

    expect([...(limiter as any).walletsByClient.keys()]).toEqual([IP]);
  });
});

describe('clientKey', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['2001:0DB8:0000:0000:1:2:3:4', '2001:db8:0:0::/64'],
    ['1:2::3:4:5:6:7', '1:2:0:3::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['::1.2.3.4', '0:0:0:0::/64'],
    ['unknown', 'unknown'],
  ])('maps %s to %s', (ip, key) => {
    expect(clientKey(ip)).toBe(key);
  });
});
