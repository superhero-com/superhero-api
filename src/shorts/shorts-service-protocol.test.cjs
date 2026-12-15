require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, createHash } = require('node:crypto');
const { serviceKeys, serviceOrigin, signServiceRequest, verifyServiceRequest, SERVICE_BODY_LIMIT } = require('./shorts-service-protocol');
const keys = { environment: 'dev', id: 'v1', secret: '12'.repeat(32) };
const timestamp = '1796126400000', nonce = '34'.repeat(24);
const target = '/api/shorts/internal/worker/v1/operations';
const body = Buffer.from('{"operationId":"example"}');

test('service authentication has a stable exact-byte wire format and directional keys', () => {
  const headers = signServiceRequest(keys, 'api', 'POST', target, body, timestamp, nonce);
  // Independent construction locks the protocol, including separators and body digest.
  const key = createHmac('sha256', Buffer.from(keys.secret, 'hex')).update('superhero-shorts-service-v1:api').digest();
  const expected = createHmac('sha256', key).update([
    'superhero-shorts-service-v1', 'dev', 'api', 'v1', 'POST', target,
    createHash('sha256').update(body).digest('hex'), timestamp, nonce,
  ].join('\n')).digest('hex');
  assert.equal(headers['x-shorts-service'], `v1.${timestamp}.${nonce}.${expected}`);
  assert.equal(verifyServiceRequest(keys, 'api', 'POST', target, body, headers, Number(timestamp)), `shorts-service:dev:api:${nonce}`);
  for (const [audience, method, path, bytes, changedKeys, changedHeaders, now] of [
    ['media', 'POST', target, body], ['api', 'GET', target, body],
    ['api', 'POST', target + '?action=publish', body], ['api', 'POST', target, Buffer.from(body + ' ')],
    ['api', 'POST', target, body, { ...keys, environment: 'production' }],
    ['api', 'POST', target, body, { ...keys, secret: '13'.repeat(32) }],
    ['api', 'POST', target, body, keys, { ...headers, origin: 'https://browser.invalid' }],
    ['api', 'POST', target, body, keys, { ...headers, cookie: 'session=1' }],
    ['api', 'POST', target, body, keys, {}, Number(timestamp)],
    ['api', 'POST', target, body, keys, headers, Number(timestamp) + 30001],
    ['api', 'POST', target, body, keys, headers, Number(timestamp) - 30001],
  ]) assert.throws(() => verifyServiceRequest(changedKeys || keys, audience, method, path, bytes, changedHeaders || headers, now || Number(timestamp)));
  assert.throws(() => signServiceRequest(keys, 'api', 'POST', target, Buffer.alloc(SERVICE_BODY_LIMIT + 1)));
});

test('rotation accepts a specifically identified previous key only during its overlap', () => {
  const old = signServiceRequest(keys, 'api', 'POST', target, body, timestamp, nonce);
  const rotated = { ...keys, id: 'v2', secret: '56'.repeat(32), previous: { id: keys.id, secret: keys.secret, until: Number(timestamp) + 1000 } };
  assert.doesNotThrow(() => verifyServiceRequest(rotated, 'api', 'POST', target, body, old, Number(timestamp)));
  assert.throws(() => verifyServiceRequest(rotated, 'api', 'POST', target, body, old, Number(timestamp) + 1001));
  assert.throws(() => serviceKeys({ SHORTS_SERVICE_SECRET: 'invalid' }));
  for (const value of ['http://media.invalid', 'https://user:pass@media.invalid', 'https://media.invalid/path', 'https://media.invalid/?q=1'])
    assert.throws(() => serviceOrigin(value, { NODE_ENV: 'production' }));
});

test('Redis rejects replays across receiver replicas and fails closed during outages', {
  skip: !process.env.SHORTS_TEST_SERVICE_REDIS_PORT,
}, async t => {
  const { ShortsServiceTransport } = require('./shorts-service-transport');
  const options = { keys, audience: 'api', origin: 'http://127.0.0.1', redis: { host: '127.0.0.1', port: Number(process.env.SHORTS_TEST_SERVICE_REDIS_PORT) } };
  const a = new ShortsServiceTransport(options), b = new ShortsServiceTransport(options);
  t.after(() => { a.onModuleDestroy(); b.onModuleDestroy(); });
  await Promise.all([a.onModuleInit(), b.onModuleInit()]);
  const request = () => ({ method: 'POST', url: target, rawBody: body, headers: signServiceRequest(keys, 'api', 'POST', target, body) });
  const first = request();
  await a.authenticate(first);
  await assert.rejects(b.authenticate(first), { status: 401 });
  await b.authenticate(request());
  b.onModuleDestroy();
  await assert.rejects(b.authenticate(request()), { status: 503 });
});
