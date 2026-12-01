export function assertShortsNetwork(env = process.env) {
  if (env.ENABLE_SHORTS !== 'true') throw new Error('Shorts is disabled');
  if (env.AE_NETWORK_ID === 'ae_mainnet') {
    if (
      env.SHORTS_TESTNET_MVP === '1' ||
      env.SHORTS_DEMO_CONNECTED_WALLET === '1' ||
      env.SHORTS_DEMO_AUTO_APPROVE === '1'
    )
      throw new Error('Testnet and demo settings cannot run on mainnet');
  } else if (
    (env.AE_NETWORK_ID && env.AE_NETWORK_ID !== 'ae_uat') ||
    env.SHORTS_TESTNET_MVP !== '1'
  ) {
    throw new Error('Select mainnet or explicitly enabled testnet Shorts');
  }
}

export function assertShortsEnvironment() {
  assertShortsNetwork();
  if (process.env.NODE_ENV === 'production') {
    if (!['ae_uat', 'ae_mainnet'].includes(process.env.AE_NETWORK_ID || ''))
      throw new Error('Set AE_NETWORK_ID=ae_uat or ae_mainnet');
    if (
      process.env.SHORTS_DEMO_CONNECTED_WALLET === '1' ||
      process.env.SHORTS_DEMO_AUTO_APPROVE === '1'
    ) {
      throw new Error('Local demo shortcuts cannot run in hosted Shorts');
    }
    const origin = new URL(process.env.SHORTS_WEB_ORIGIN || '');
    if (
      origin.protocol !== 'https:' ||
      origin.origin !== process.env.SHORTS_WEB_ORIGIN
    ) {
      throw new Error(
        'SHORTS_WEB_ORIGIN must be the exact HTTPS website origin',
      );
    }
  }
}

/** Runtime values only. Errors identify the setting without echoing its contents. */
export function shortsJsonValue(
  value: string | undefined,
  name: string,
  limit = 16384,
): any {
  if (!value || Buffer.byteLength(value, 'utf8') > limit)
    throw new Error(`${name} must contain JSON of at most ${limit} bytes`);
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error();
    return parsed;
  } catch {
    throw new Error(`${name} contains invalid JSON`);
  }
}

export function shortsSecretValue(
  value: string | undefined,
  name: string,
  hex = false,
): string {
  const secret = value?.trim();
  if (
    !secret ||
    Buffer.byteLength(secret, 'utf8') > 4096 ||
    /[\r\n\0]/.test(secret) ||
    (hex && !/^[a-f0-9]{64}$/.test(secret))
  )
    throw new Error(
      `${name} must contain ${hex ? 'a 256-bit lowercase hex key' : 'a bounded secret value'}`,
    );
  return secret;
}

/** The managed media ingress serves storage, scanner, transfer and playback. */
export function shortsServiceOrigin(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  assertNoLegacyShortsConfiguration(env);
  const raw = env.SHORTS_SERVICE_URL;
  if (raw === undefined || raw === '') return undefined;
  try {
    const url = new URL(raw);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      (url.protocol !== 'https:' &&
        !(
          url.protocol === 'http:' &&
          loopback &&
          env.NODE_ENV !== 'production'
        ))
    )
      throw new Error();
    return url.origin;
  } catch {
    throw new Error(
      'SHORTS_SERVICE_URL must be an HTTPS origin (loopback HTTP is allowed only in development)',
    );
  }
}

/** Fail before selecting a different release or silently ignoring old credentials. */
export function assertNoLegacyShortsConfiguration(env: NodeJS.ProcessEnv) {
  const retired = {
    SHORTS_DEPLOYMENT_FILE: 'SHORTS_DEPLOYMENT_JSON',
    SHORTS_CONTRACT_ARTIFACT: 'SHORTS_CONTRACT_ARTIFACT_JSON',
    SHORTS_PUBLISHING_POLICY_FILE: 'SHORTS_PUBLISHING_POLICY_JSON',
    SHORTS_OPERATOR_KEY_FILE: 'SHORTS_OPERATOR_KEY_JSON',
    SHORTS_LIKE_SPONSOR_KEY_FILE: 'SHORTS_LIKE_SPONSOR_KEY_JSON',
    SHORTS_LIKE_SPONSOR_POLICY_FILE: 'SHORTS_LIKE_SPONSOR_POLICY_JSON',
    SHORTS_LIKE_SPONSOR_ROLES_FILE: 'SHORTS_LIKE_SPONSOR_ROLES_JSON',
    SHORTS_RATE_KEY_FILE: 'SHORTS_RATE_KEY',
    SHORTS_PRIVATE_S3_CREDENTIALS_FILE: 'SHORTS_PRIVATE_S3_CREDENTIALS_JSON',
    SHORTS_PRIVATE_ENCRYPTION_KEYS_FILE: 'SHORTS_PRIVATE_ENCRYPTION_KEYS_JSON',
    SHORTS_MEDIA_TRANSFER_KEY_FILE: 'SHORTS_MEDIA_TRANSFER_KEY',
    SHORTS_MODERATION_TOKEN_FILE: 'SHORTS_MODERATION_TOKEN',
    SHORTS_STREAM_KEY_FILE: 'SHORTS_STREAM_KEY',
    SHORTS_VERSION_READBACK_KEY_FILE: 'SHORTS_VERSION_READBACK_KEY',
    SHORTS_IPFS_TOKEN_FILE: 'SHORTS_IPFS_TOKEN',
    SHORTS_STORAGE_CONTROL_TOKEN_FILE: 'SHORTS_STORAGE_CONTROL_TOKEN',
    SHORTS_CLEANUP_CONTROL_DB_CREDENTIALS_FILE:
      'SHORTS_CLEANUP_CONTROL_DB_CREDENTIALS_JSON',
    SHORTS_HLS_REDIS_PASSWORD_FILE: 'SHORTS_HLS_REDIS_PASSWORD',
    SHORTS_PIN_TOKEN_FILE: 'SHORTS_PIN_TOKEN',
    SHORTS_MODERATION_URL: 'SHORTS_SERVICE_URL',
    SHORTS_STREAM_INTERNAL_URL: 'SHORTS_SERVICE_URL',
    SHORTS_MEDIA_TRANSFER_URL: 'SHORTS_SERVICE_URL',
    SHORTS_VERSION_READBACK_URL: 'SHORTS_SERVICE_URL',
    SHORTS_PRIVATE_S3_ENDPOINT: 'SHORTS_SERVICE_URL',
    SHORTS_PRIVATE_S3_UPLOAD_ENDPOINT: 'SHORTS_SERVICE_URL',
  };
  for (const [old, replacement] of Object.entries(retired)) {
    if (env[old] !== undefined)
      throw new Error(
        `Replace ${old} with ${replacement}; Shorts configuration accepts runtime values, not file paths`,
      );
  }
}
