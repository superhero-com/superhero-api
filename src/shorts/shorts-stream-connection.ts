import { shortsServiceOrigin } from './shorts-environment';
import { serviceKeys, serviceProofKey } from './shorts-service-protocol';
export function shortsStreamConnection() {
  const origin = shortsServiceOrigin();
  if (!origin) return undefined;
  return { origin, key: serviceProofKey('stream', serviceKeys()) };
}
export async function shortsStreamKey(key: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return key;
}
