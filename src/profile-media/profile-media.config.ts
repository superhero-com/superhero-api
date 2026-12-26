import {
  AccountMemory,
  Encoding,
  isAddressValid,
  isEncoded,
} from '@aeternity/aepp-sdk';
import {
  deploymentOrigins,
  profileImagesUrl,
  trustedOrigin,
} from '../configs/deployment-origins';
import { NETWORKS } from '../configs/network';
import { parseAllowedOrigins } from '../configs/allowed-origins';
import { shortsSecretValue } from '../shorts/shorts-environment';

export const PROFILE_MEDIA_CONFIG = Symbol('PROFILE_MEDIA_CONFIG');
export type ImageRole = 'avatar' | 'cover';
export type MediaRole = ImageRole | 'post';
export interface ProfileMediaConfig {
  enabled: boolean;
  network: 'ae_mainnet' | 'ae_uat';
  contract: `ct_${string}`;
  storageContract?: `ct_${string}`;
  node: string;
  origin: string;
  /** Every website origin wallet sign-in accepts; `origin` is the first. */
  origins: string[];
  publicUrl: string;
  maxStoredBytes: number;
  /** Post and article images all wallets together may upload per day. */
  postUploadsPerDay: number;
  scope: string;
}
export const IMAGE_PART_BYTES = 1024 * 1024;
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const imageRole = (value: unknown): value is ImageRole =>
  value === 'avatar' || value === 'cover';
export const mediaRole = (value: unknown): value is MediaRole =>
  imageRole(value) || value === 'post';
export const imageCid = (value: unknown): value is string =>
  typeof value === 'string' && /^bafy[a-z2-7]{55}$/.test(value);
export const imageAddress = (value: unknown): value is `ak_${string}` =>
  typeof value === 'string' && isAddressValid(value, Encoding.AccountAddress);

export function profileMediaConfig(): ProfileMediaConfig {
  if (process.env.PROFILE_MEDIA_ENABLED !== 'true')
    return { enabled: false } as ProfileMediaConfig;
  const network = process.env.AE_NETWORK_ID || '';
  const contract = process.env.PROFILE_MEDIA_CONTRACT || '';
  const storageContract =
    process.env.PROFILE_MEDIA_STORAGE_CONTRACT || contract;
  if (
    (network !== 'ae_mainnet' && network !== 'ae_uat') ||
    !isAddressValid(contract, Encoding.ContractAddress) ||
    !isAddressValid(storageContract, Encoding.ContractAddress)
  )
    throw new Error(
      'Profile media requires an explicit network and AddressLink contract',
    );
  for (const [old, replacement] of Object.entries({
    PROFILE_MEDIA_PROVIDER_KEY_FILE: 'PROFILE_MEDIA_PROVIDER_KEY',
    PROFILE_MEDIA_IPFS_TOKEN_FILE: 'PROFILE_MEDIA_IPFS_TOKEN',
    PROFILE_MEDIA_CLEANUP_S3_CREDENTIALS_FILE:
      'PROFILE_MEDIA_CLEANUP_S3_CREDENTIALS_JSON',
  })) {
    if (process.env[old]) throw new Error(`Replace ${old} with ${replacement}`);
  }
  const maxStoredBytes = Number(
    process.env.PROFILE_MEDIA_MAX_STORED_BYTES || 268435456,
  );
  if (
    !Number.isSafeInteger(maxStoredBytes) ||
    maxStoredBytes < 1048576 ||
    maxStoredBytes > 1073741824
  )
    throw new Error('Invalid profile media storage budget');
  const postUploadsPerDay = Number(
    process.env.PROFILE_MEDIA_POST_UPLOADS_PER_DAY || 100,
  );
  if (
    !Number.isSafeInteger(postUploadsPerDay) ||
    postUploadsPerDay < 1 ||
    postUploadsPerDay > 100_000
  )
    throw new Error('Invalid PROFILE_MEDIA_POST_UPLOADS_PER_DAY');
  return {
    maxStoredBytes,
    postUploadsPerDay,
    enabled: true,
    network,
    contract: contract as `ct_${string}`,
    storageContract: storageContract as `ct_${string}`,
    node: NETWORKS[network].url,
    ...webOrigins(network),
    publicUrl: profileImagesUrl(network),
    scope: `${network}:${contract}`,
  };
}

/**
 * `SHORTS_WEB_ORIGIN` (or the deployment's website) first, then any extra
 * origins in the comma list `PROFILE_MEDIA_WEB_ORIGINS`, e.g. a preview site.
 */
function webOrigins(network: 'ae_mainnet' | 'ae_uat') {
  const origin = trustedOrigin(
    process.env.SHORTS_WEB_ORIGIN || deploymentOrigins(network).web,
    'profile media',
  );
  const extra = (process.env.PROFILE_MEDIA_WEB_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => trustedOrigin(value, 'profile media'));
  return { origin, origins: [...new Set([origin, ...extra])] };
}

/** Cookie-authenticated viewer reads and writes use the same origin policy as CORS. */
export function viewerOrigins(
  config: ProfileMediaConfig,
  allowed = parseAllowedOrigins(),
) {
  if (!config.enabled) return [];
  return (config.origins ?? [config.origin]).filter(
    (origin) =>
      allowed === true || (Array.isArray(allowed) && allowed.includes(origin)),
  );
}

/** The sign-in origin for a request: its Origin when allowed, else the default. */
export function profileMediaOrigin(
  config: Pick<ProfileMediaConfig, 'origin' | 'origins'>,
  requestOrigin?: string,
) {
  return requestOrigin && config.origins?.includes(requestOrigin)
    ? requestOrigin
    : config.origin;
}

/** Only the signing API and provider operations load this account. */
export function profileMediaProviderAccount() {
  const key = shortsSecretValue(
    process.env.PROFILE_MEDIA_PROVIDER_KEY,
    'PROFILE_MEDIA_PROVIDER_KEY',
  );
  if (!isEncoded(key, Encoding.AccountSecretKey))
    throw new Error('PROFILE_MEDIA_PROVIDER_KEY must be an AE secret key');
  return new AccountMemory(key);
}
