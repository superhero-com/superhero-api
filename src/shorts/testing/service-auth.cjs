const assert = require('node:assert/strict');
const { UnauthorizedException } = require('@nestjs/common');
const protocol = require('../shorts-service-protocol');
const { ShortsServiceTransport } = require('../shorts-service-transport');

// Synthetic identities for HTTP fixtures. Production configuration never imports this file.
function install() {
  process.env.SHORTS_SERVICE_ENVIRONMENT = 'test';
  process.env.SHORTS_SERVICE_SECRET ||= 'ab'.repeat(32);
}
function outgoing(url, init, audience = 'media') {
  const endpoint = new URL(url);
  const headers = Object.fromEntries(Object.entries(init.headers).map(([key, value]) => [key.toLowerCase(), value]));
  assert.ok(protocol.verifyServiceRequest(protocol.serviceKeys(), audience, init.method || 'GET',
    endpoint.pathname + endpoint.search, Buffer.from(init.body || ''), headers));
}
function headers(target, body, secret = process.env.SHORTS_SERVICE_SECRET) {
  return protocol.signServiceRequest({ ...protocol.serviceKeys(), secret }, 'api', 'POST', target, Buffer.from(JSON.stringify(body)));
}
function provider() {
  const seen = new Set();
  return { provide: ShortsServiceTransport, useValue: { async authenticate(req) {
    try {
      const id = protocol.verifyServiceRequest(protocol.serviceKeys(), 'api', req.method, req.originalUrl || req.url,
        req.rawBody || Buffer.alloc(0), req.headers);
      if (seen.has(id)) throw new Error();
      seen.add(id);
    } catch { throw new UnauthorizedException(); }
  } } };
}
module.exports = { install, outgoing, headers, provider, proof: protocol.serviceProofKey };
