import {
  AccountMemory,
  Encoding,
  isAddressValid,
  isEncoded,
} from '@aeternity/aepp-sdk';
import { NETWORKS } from '../configs/network';
import { shortsSecretValue } from '../shorts/shorts-environment';

export const PROFILE_MEDIA_CONFIG = Symbol('PROFILE_MEDIA_CONFIG');
export const PROFILE_MEDIA_IPFS = Symbol('PROFILE_MEDIA_IPFS');
export interface ProfileMediaIpfs {
  api: string;
  token: string;
}
export type ImageRole = 'avatar' | 'cover';
export type MediaRole = ImageRole | 'post';
export interface ProfileMediaConfig {
  enabled: boolean;
  network: 'ae_mainnet' | 'ae_uat';
  contract: `ct_${string}`;
  storageContract?: `ct_${string}`;
  node: string;
  origin: string;
  publicUrl: string;
  maxStoredBytes: number;
  scope: string;
}
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const imageRole = (value: unknown): value is ImageRole =>
  value === 'avatar' || value === 'cover';
export const mediaRole = (value: unknown): value is MediaRole =>
  imageRole(value) || value === 'post';
export const imageCid = (value: unknown): value is string =>
  typeof value === 'string' && /^bafy[a-z2-7]{55}$/.test(value);
export const imageAddress = (value: unknown): value is `ak_${string}` =>
  typeof value === 'string' && isAddressValid(value, Encoding.AccountAddress);

function endpoint(value: string, path?: string) {
  if (!URL.canParse(value)) throw new Error('Invalid profile media endpoint');
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' &&
      !(
        local &&
        url.protocol === 'http:' &&
        process.env.NODE_ENV !== 'production'
      )) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (path !== undefined && url.pathname !== path)
  )
    throw new Error('Invalid profile media endpoint');
  return url.href.replace(/\/$/, '');
}

// The wallet signs the website origin. Never derive it from request headers.
function deploymentOrigins(network: ProfileMediaConfig['network']) {
  if (network === 'ae_uat')
    return { web: 'https://superhero.stream', api: 'https://superhero.stream' };
  if (process.env.SHORTS_SERVICE_ENVIRONMENT === 'mainnet-development')
    return {
      web: 'https://dev.superhero.chat',
      api: 'https://api.dev.superhero.chat',
    };
  return { web: 'https://superhero.com', api: 'https://api.superhero.com' };
}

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
  const { web, api } = deploymentOrigins(network);
  const apiOrigin = endpoint(process.env.SUPERHERO_API_URL || api, '/');
  return {
    maxStoredBytes,
    enabled: true,
    network,
    contract: contract as `ct_${string}`,
    storageContract: storageContract as `ct_${string}`,
    node: NETWORKS[network].url,
    origin: endpoint(process.env.SHORTS_WEB_ORIGIN || web, '/'),
    publicUrl: `${apiOrigin}/profile-images`,
    scope: `${network}:${contract}`,
  };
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

/** Only the image worker talks to IPFS. Empty overrides inherit Shorts settings. */
export function profileMediaIpfsConfig(
  config: ProfileMediaConfig,
): ProfileMediaIpfs | null {
  if (!config.enabled) return null;
  const tokenName = process.env.PROFILE_MEDIA_IPFS_TOKEN
    ? 'PROFILE_MEDIA_IPFS_TOKEN'
    : 'SHORTS_IPFS_TOKEN';
  return {
    api: endpoint(
      process.env.PROFILE_MEDIA_IPFS_API || process.env.SHORTS_IPFS_API || '',
      '/api/v0',
    ),
    token: shortsSecretValue(process.env[tokenName], tokenName, true),
  };
}
