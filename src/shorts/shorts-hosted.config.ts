import 'dotenv/config';
import { assertShortsNetwork, shortsServiceOrigin } from './shorts-environment';
import { shortsRateKey } from './shorts-rate.config';
import { serviceKeys } from './shorts-service-protocol';

/** Validate required runtime values before constructing any optional providers. */
export function shortsHostedConfigured(): boolean {
  try {
    assertShortsNetwork();
    if (!['ae_uat', 'ae_mainnet'].includes(process.env.AE_NETWORK_ID || ''))
      throw new Error();
    if (!shortsServiceOrigin()) throw new Error();
    serviceKeys();
    shortsRateKey();
    return true;
  } catch {
    return false;
  }
}
