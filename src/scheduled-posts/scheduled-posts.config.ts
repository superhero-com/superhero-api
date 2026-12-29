import { Logger } from '@nestjs/common';
import { toAettos } from '@aeternity/aepp-sdk';
import { ACTIVE_NETWORK } from '../configs/network';
import { parseProfilePrivateKeyBytes } from '../profile/services/profile-private-key.util';
import { getActiveContractAddresses } from '../social/config/post-contracts.config';

export const SCHEDULED_POSTS_CONFIG = Symbol('SCHEDULED_POSTS_CONFIG');

const MINUTE = 60_000;
export const QUOTE_VALID_MS = 10 * MINUTE;
/** A payment sent just before the quote ended can still be mined after it. */
export const QUOTE_KEPT_MS = 180 * MINUTE;
/** Long enough for a payment to be mined and confirmed first. */
export const MIN_LEAD_MS = 10 * MINUTE;
export const MAX_AHEAD_MS = 90 * 24 * 60 * MINUTE;
/** After this a post is marked missed instead of appearing late. */
export const CUT_OFF_MS = 60 * MINUTE;
/** Key blocks on top before a transaction counts as final. */
export const CONFIRMATIONS = 2;
export const PAYMENT_MAX_TTL_BLOCKS = 40;
export const PUBLISH_TTL_BLOCKS = 5;
export const PUBLISH_BATCH = 10;
export const MAX_WAITING_PER_AUTHOR = 30;
export const MAX_TITLE_BYTES = 10_000;
/** The quote covers this much more than publishing costs right now. */
export const QUOTE_MARGIN_PERCENT = 25n;
export const PAYMENT_PAYLOAD_PREFIX = 'superhero-schedule:';

export interface EncryptionKey {
  id: string;
  key: Uint8Array;
}

export interface ScheduledPostsConfig {
  enabled: boolean;
  /** No new scheduled posts, and nothing new is published. */
  paused: boolean;
  network: string;
  contract: string;
  node: string;
  middleware: string;
  scope: string;
  privateKey: string;
  /** The first encrypts; all of them can decrypt. */
  keys: EncryptionKey[];
  /** What publishing may cost above the paid fee when the gas price rose. */
  maxExtra: bigint;
}

/** `id:64 hex characters`, comma separated, newest first. */
export function parseEncryptionKeys(value: string): EncryptionKey[] {
  const keys = value.split(',').map((entry) => {
    const match = /^([a-z0-9-]{1,32}):([a-f0-9]{64})$/.exec(entry.trim());
    if (!match) throw new Error('expected id:key pairs of 64 hex characters');
    return { id: match[1], key: Uint8Array.from(Buffer.from(match[2], 'hex')) };
  });
  if (new Set(keys.map(({ id }) => id)).size !== keys.length)
    throw new Error('key ids must differ');
  return keys;
}

/** Off unless the posting account and the encryption key are both configured. */
export function scheduledPostsConfig(
  env: NodeJS.ProcessEnv = process.env,
): ScheduledPostsConfig {
  const [contract] = getActiveContractAddresses();
  const network = ACTIVE_NETWORK.networkId;
  const base = {
    enabled: false,
    paused: env.SCHEDULED_POSTS_PAUSED?.trim().toLowerCase() === 'true',
    network,
    contract,
    node: ACTIVE_NETWORK.url,
    middleware: ACTIVE_NETWORK.middlewareUrl,
    scope: `${network}:${contract}`,
    privateKey: '',
    keys: [],
    maxExtra: 0n,
  };
  const privateKey = env.SCHEDULED_POSTS_PRIVATE_KEY?.trim();
  const keys = env.SCHEDULED_POSTS_ENCRYPTION_KEYS?.trim();
  if (!privateKey || !keys) return base;
  // A mistake here turns off this feature, not the whole API. The messages
  // never repeat a value.
  const off = (setting: string) => {
    new Logger('ScheduledPosts').error(
      `Scheduled posts are off: ${setting} is not valid`,
    );
    return base;
  };
  if (env.PROFILE_MEDIA_ENABLED !== 'true') return off('PROFILE_MEDIA_ENABLED');
  try {
    parseProfilePrivateKeyBytes(privateKey);
  } catch {
    return off('SCHEDULED_POSTS_PRIVATE_KEY');
  }
  const extra = env.SCHEDULED_POSTS_MAX_EXTRA_AE?.trim() || '0.02';
  if (!/^\d{1,3}(\.\d{1,18})?$/.test(extra))
    return off('SCHEDULED_POSTS_MAX_EXTRA_AE');
  try {
    return {
      ...base,
      enabled: true,
      privateKey,
      keys: parseEncryptionKeys(keys),
      maxExtra: BigInt(toAettos(extra)),
    };
  } catch {
    return off('SCHEDULED_POSTS_ENCRYPTION_KEYS');
  }
}
