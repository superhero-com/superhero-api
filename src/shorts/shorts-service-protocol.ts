import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/** Wire protocol shared with superhero-shorts; covered by identical golden vectors. */
export type ServiceAudience = 'api' | 'media';
export interface ServiceKeys {
  environment: string;
  id: string;
  secret: string;
  previous?: { id: string; secret: string; until: number };
}
const label = /^[a-zA-Z0-9_-]{1,64}$/;
const hex = /^[a-f0-9]{64}$/;
export const SERVICE_WINDOW_MS = 30000;
export const SERVICE_BODY_LIMIT = 2 * 1024 * 1024;

export function serviceKeys(env = process.env): ServiceKeys {
  const environment = env.SHORTS_SERVICE_ENVIRONMENT;
  const id = env.SHORTS_SERVICE_KEY_ID || 'v1';
  const secret = env.SHORTS_SERVICE_SECRET;
  if (
    !label.test(environment || '') ||
    !label.test(id) ||
    !hex.test(secret || '')
  )
    throw new Error(
      'Configure SHORTS_SERVICE_ENVIRONMENT and SHORTS_SERVICE_SECRET',
    );
  const result: ServiceKeys = {
    environment: environment!,
    id,
    secret: secret!,
  };
  const previous = env.SHORTS_SERVICE_PREVIOUS_SECRET;
  const previousId = env.SHORTS_SERVICE_PREVIOUS_KEY_ID;
  const until = Date.parse(env.SHORTS_SERVICE_PREVIOUS_UNTIL || '');
  if (previous || previousId || env.SHORTS_SERVICE_PREVIOUS_UNTIL) {
    if (
      !hex.test(previous || '') ||
      !label.test(previousId || '') ||
      previousId === id ||
      previous === secret ||
      !Number.isFinite(until) ||
      until > Date.now() + 86400000
    )
      throw new Error('Invalid service key rotation configuration');
    result.previous = { id: previousId!, secret: previous!, until };
  }
  return result;
}

export function serviceOrigin(value: string | undefined, env = process.env) {
  const url = new URL(value || '');
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' &&
      !(
        env.NODE_ENV !== 'production' &&
        url.protocol === 'http:' &&
        (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
          (env.SHORTS_LOCAL_DOCKER === '1' &&
            url.hostname === 'host.docker.internal'))
      ))
  )
    throw new Error('Service URLs must be HTTPS origins');
  return url.origin;
}

function message(
  environment: string,
  audience: ServiceAudience,
  method: string,
  target: string,
  body: Buffer,
  id: string,
  timestamp: string,
  nonce: string,
) {
  // Sign the exact request target, never Host or proxy-supplied forwarding headers.
  if (
    !/^\/[\x21-\x7e]*$/.test(target) ||
    target.includes('#') ||
    /[\r\n]/.test(method) ||
    body.length > SERVICE_BODY_LIMIT
  )
    throw new Error('Invalid service request');
  return [
    'superhero-shorts-service-v1',
    environment,
    audience,
    id,
    method,
    target,
    createHash('sha256').update(body).digest('hex'),
    timestamp,
    nonce,
  ].join('\n');
}
function signature(secret: string, audience: ServiceAudience, value: string) {
  const key = createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(`superhero-shorts-service-v1:${audience}`)
    .digest();
  return createHmac('sha256', key).update(value).digest('hex');
}
export function signServiceRequest(
  keys: ServiceKeys,
  audience: ServiceAudience,
  method: string,
  target: string,
  body = Buffer.alloc(0),
  timestamp = String(Date.now()),
  nonce = randomBytes(24).toString('hex'),
) {
  const mac = signature(
    keys.secret,
    audience,
    message(
      keys.environment,
      audience,
      method,
      target,
      body,
      keys.id,
      timestamp,
      nonce,
    ),
  );
  return { 'x-shorts-service': `${keys.id}.${timestamp}.${nonce}.${mac}` };
}

/** Returns a bounded replay-cache identity only after authenticating all bytes. */
export function verifyServiceRequest(
  keys: ServiceKeys,
  audience: ServiceAudience,
  method: string,
  target: string,
  body: Buffer,
  headers: Record<string, string | string[] | undefined>,
  now = Date.now(),
) {
  const value = headers['x-shorts-service'];
  if (
    headers.origin ||
    headers.cookie ||
    headers.authorization ||
    typeof value !== 'string' ||
    value.length > 240
  )
    throw new Error('Unauthorized service request');
  const [id, timestamp, nonce, mac, extra] = value.split('.');
  if (
    extra !== undefined ||
    !label.test(id) ||
    !/^\d{13}$/.test(timestamp) ||
    !/^[a-f0-9]{48}$/.test(nonce) ||
    !hex.test(mac) ||
    Math.abs(now - Number(timestamp)) > SERVICE_WINDOW_MS
  )
    throw new Error('Unauthorized service request');
  const secret =
    id === keys.id
      ? keys.secret
      : id === keys.previous?.id && now <= keys.previous.until
        ? keys.previous.secret
        : undefined;
  if (
    !secret ||
    !timingSafeEqual(
      Buffer.from(mac, 'hex'),
      Buffer.from(
        signature(
          secret,
          audience,
          message(
            keys.environment,
            audience,
            method,
            target,
            body,
            id,
            timestamp,
            nonce,
          ),
        ),
        'hex',
      ),
    )
  )
    throw new Error('Unauthorized service request');
  // Key ID is deliberately excluded: rotation must not reopen a used nonce.
  return `shorts-service:${keys.environment}:${audience}:${nonce}`;
}

export function serviceProofKey(
  purpose: 'transfer' | 'versions' | 'stream',
  keys = serviceKeys(),
) {
  return createHmac('sha256', Buffer.from(keys.secret, 'hex'))
    .update(`superhero-shorts-proof-v1:${keys.environment}:${purpose}`)
    .digest('hex');
}
export function serviceHeaders(
  audience: ServiceAudience,
  method: string,
  target: string,
  body = '',
) {
  return signServiceRequest(
    serviceKeys(),
    audience,
    method,
    target,
    Buffer.from(body),
  );
}
