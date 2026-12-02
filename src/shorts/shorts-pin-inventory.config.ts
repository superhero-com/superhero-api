import { shortsSecretValue } from './shorts-environment';
import { createHash } from 'node:crypto';
import { retentionConfig, RetentionConfig } from './shorts-retention.config';

export const SHORTS_PIN_INVENTORY_CONFIG = Symbol(
  'SHORTS_PIN_INVENTORY_CONFIG',
);
export interface PinInventoryConfig extends RetentionConfig {
  api: string;
  token: string;
  peerId: string;
  storageId: string;
}
export async function pinInventoryConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<PinInventoryConfig> {
  const deployment = await retentionConfig(env);
  const api = new URL(env.SHORTS_PIN_API || '');
  const peerId = env.SHORTS_PIN_PEER_ID || '';
  if (
    api.username ||
    api.password ||
    api.search ||
    api.hash ||
    api.pathname !== '/api/v0' ||
    !/^[a-zA-Z0-9]{32,120}$/.test(peerId) ||
    !(
      api.protocol === 'https:' ||
      (api.protocol === 'http:' &&
        env.NODE_ENV !== 'production' &&
        env.SHORTS_PIN_ALLOW_LOOPBACK === '1' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname))
    )
  )
    throw new Error(
      'Pin inventory requires private HTTPS and an explicit node identity',
    );
  const token = shortsSecretValue(
    env.SHORTS_PIN_TOKEN,
    'SHORTS_PIN_TOKEN',
    true,
  );
  return {
    ...deployment,
    api: api.href,
    token,
    peerId,
    storageId: createHash('sha256')
      .update(JSON.stringify([api.href, peerId]))
      .digest('hex'),
  };
}
