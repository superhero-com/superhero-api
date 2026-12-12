import { createHmac } from 'node:crypto';
import { serviceKeys } from './shorts-service-protocol';
import { BadRequestException } from '@nestjs/common';
import { shortsSecretValue } from './shorts-environment';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import type { Request } from 'express';
import type { RedisOptions } from 'ioredis';
import { REDIS_CONFIG } from '../configs/redis';
import { resolveClientIp } from '../configs/client-ip';

export const SHORTS_RATE_CONFIG = Symbol('SHORTS_RATE_CONFIG');
export interface ShortsRateConfig {
  key: Buffer;
  client: (request: Request) => string;
  redis: RedisOptions;
}

/** Use the API's resolved client address; Shorts has no separate proxy policy. */
export function shortsClientIdentity() {
  return (request: Request) => {
    try {
      const peer = request.socket.remoteAddress;
      if (!peer || !isIP(peer) || peer.includes('%')) throw new Error();
      const client = request.ip || resolveClientIp(request.headers, peer);
      if (!isIP(client) || client.includes('%')) throw new Error();
      const address = ipaddr.process(client);
      // IPv4-mapped IPv6 uses the same identity as IPv4. IPv6 privacy addresses
      // share a /64 budget; changing an interface ID must not reset admission.
      const bytes = address.toByteArray();
      return address.kind() === 'ipv4'
        ? `v4:${bytes.join('.')}`
        : `v6:${Buffer.from(bytes.slice(0, 8)).toString('hex')}`;
    } catch {
      throw new BadRequestException('Invalid client network identity');
    }
  };
}

export async function shortsRateConfig(): Promise<ShortsRateConfig> {
  const client = shortsClientIdentity();
  const key = shortsRateKey();
  return { key, client, redis: REDIS_CONFIG };
}

/** One service secret is sufficient; an existing rate key can preserve bucket identities. */
export function shortsRateKey(env = process.env): Buffer {
  if (env.SHORTS_RATE_KEY)
    return Buffer.from(
      shortsSecretValue(env.SHORTS_RATE_KEY, 'SHORTS_RATE_KEY', true),
      'hex',
    );
  const keys = serviceKeys(env);
  return createHmac('sha256', Buffer.from(keys.secret, 'hex'))
    .update('superhero-shorts-api-rate-v1\0' + keys.environment)
    .digest();
}
