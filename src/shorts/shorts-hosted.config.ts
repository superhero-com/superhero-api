import 'dotenv/config';
import {
  assertShortsNetwork,
  shortsSecretValue,
  shortsServiceOrigin,
} from './shorts-environment';
import { serviceKeys } from './shorts-service-protocol';
import { shortsApiCoordinatorCredentials } from './shorts-api-coordinator.config';

/** Validate required runtime values before constructing any optional providers. */
export function shortsHostedConfigured(): boolean {
  if (process.env.ENABLE_SHORTS !== 'true') return false;
  try {
    assertShortsNetwork();
    if (!['ae_uat', 'ae_mainnet'].includes(process.env.AE_NETWORK_ID || ''))
      throw new Error();
    if (!shortsServiceOrigin()) throw new Error();
    serviceKeys();
    shortsSecretValue(process.env.SHORTS_RATE_KEY, 'SHORTS_RATE_KEY', true);
    shortsApiCoordinatorCredentials();
    return true;
  } catch {
    return false;
  }
}
