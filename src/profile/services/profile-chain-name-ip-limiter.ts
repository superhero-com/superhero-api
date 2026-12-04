import { isIPv6 } from 'net';

const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** An IPv6 user usually holds a whole /64, so the limit applies to the prefix. */
export function clientKey(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  const address = ip.split('%')[0];
  if (!isIPv6(address)) return ip;

  const [head, tail] = address.toLowerCase().split('::');
  const split = (part: string) => (part ? part.split(':') : []);
  // An embedded IPv4 suffix fills two groups.
  const width = (part: string) =>
    split(part).reduce((sum, group) => sum + (group.includes('.') ? 2 : 1), 0);
  const groups =
    tail === undefined
      ? split(head)
      : [
          ...split(head),
          ...Array<string>(8 - width(head) - width(tail)).fill('0'),
          ...split(tail),
        ];
  const prefix = groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(':');
  return `${prefix}::/64`;
}

type Slot = { startedAt: number; holds: number };

/**
 * Caps the wallets one client IP can start a sponsored claim for in a rolling
 * 24 h. Counts live in memory: a restart clears them, like the spend queue.
 */
export class ProfileChainNameIpLimiter {
  private readonly walletsByClient = new Map<string, Map<string, Slot>>();
  private lastSweep = 0;

  constructor(private readonly maxWalletsPerDay: number) {}

  hasRoom(ip: string, now = Date.now()): boolean {
    if (this.maxWalletsPerDay <= 0) return true;
    return this.activeWallets(clientKey(ip), now).size < this.maxWalletsPerDay;
  }

  /**
   * Returns the slot's release, or null at the limit. Each request holds the
   * wallet's slot until it fails and an accepted one never lets go, so a failed
   * retry or overlapping request can't free the slot of an accepted claim.
   */
  reserve(ip: string, address: string, now = Date.now()): (() => void) | null {
    if (this.maxWalletsPerDay <= 0) return () => undefined;
    this.sweep(now);
    const key = clientKey(ip);
    const wallets = this.activeWallets(key, now);
    const slot = wallets.get(address) ?? { startedAt: now, holds: 0 };
    if (!wallets.has(address)) {
      if (wallets.size >= this.maxWalletsPerDay) return null;
      wallets.set(address, slot);
      this.walletsByClient.set(key, wallets);
    }

    slot.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--slot.holds > 0 || wallets.get(address) !== slot) return;
      wallets.delete(address);
      if (wallets.size === 0 && this.walletsByClient.get(key) === wallets) {
        this.walletsByClient.delete(key);
      }
    };
  }

  private activeWallets(key: string, now: number): Map<string, Slot> {
    const wallets = this.walletsByClient.get(key);
    if (!wallets) return new Map();
    for (const [address, slot] of wallets) {
      if (now - slot.startedAt >= DAY_MS) wallets.delete(address);
    }
    if (wallets.size === 0) this.walletsByClient.delete(key);
    return wallets;
  }

  // Clients that never come back would otherwise keep their entries forever.
  private sweep(now: number): void {
    if (now - this.lastSweep < SWEEP_INTERVAL_MS) return;
    this.lastSweep = now;
    for (const key of [...this.walletsByClient.keys()]) {
      this.activeWallets(key, now);
    }
  }
}
