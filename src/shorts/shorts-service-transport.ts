import {
  ShortsAvailabilityService,
  shortsStartup,
} from './shorts-availability.service';
import {
  Optional,
  Inject,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException,
  HttpException,
} from '@nestjs/common';
import Redis, { RedisOptions } from 'ioredis';
import { IncomingMessage } from 'node:http';
import {
  ServiceAudience,
  ServiceKeys,
  SERVICE_BODY_LIMIT,
  SERVICE_WINDOW_MS,
  signServiceRequest,
  verifyServiceRequest,
} from './shorts-service-protocol';

export const SHORTS_SERVICE_TRANSPORT = Symbol('SHORTS_SERVICE_TRANSPORT');
export interface ServiceTransportConfig {
  keys: ServiceKeys;
  audience: ServiceAudience;
  origin: string;
  redis: RedisOptions;
}

@Injectable()
export class ShortsServiceTransport implements OnModuleDestroy, OnModuleInit {
  readonly redis: Redis;
  private active = 0;
  private connecting: Promise<void>;
  constructor(
    @Inject(SHORTS_SERVICE_TRANSPORT) readonly config: ServiceTransportConfig,
    @Optional() private readonly availability?: ShortsAvailabilityService,
  ) {
    this.redis = new Redis({
      ...config.redis,
      keyPrefix: '',
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      connectTimeout: 1000,
      commandTimeout: 1000,
      enableOfflineQueue: false,
      retryStrategy: () => 1000,
    });
    this.redis.on('error', () => {});
    this.connecting = this.redis.connect();
    void this.connecting.catch(() => {});
  }
  async onModuleInit() {
    await shortsStartup(
      this.availability,
      'ShortsServiceTransport',
      async () => {
        try {
          await this.connecting;
          await this.redis.ping();
        } catch (error) {
          this.redis.disconnect();
          throw error;
        }
      },
    );
  }
  onModuleDestroy() {
    this.redis.disconnect();
  }
  headers(method: string, target: string, body = Buffer.alloc(0)) {
    return signServiceRequest(
      this.config.keys,
      this.config.audience === 'api' ? 'media' : 'api',
      method,
      target,
      body,
    );
  }
  async authenticate(
    req: IncomingMessage & { rawBody?: Buffer; originalUrl?: string },
  ) {
    let nonce: string;
    try {
      const body =
        req.rawBody ||
        (!req.headers['transfer-encoding'] &&
        (!req.headers['content-length'] ||
          req.headers['content-length'] === '0')
          ? Buffer.alloc(0)
          : undefined);
      if (!body) throw new Error();
      nonce = verifyServiceRequest(
        this.config.keys,
        this.config.audience,
        req.method!,
        req.originalUrl || req.url!,
        body,
        req.headers,
      );
    } catch {
      throw new UnauthorizedException('Invalid service authentication');
    }
    let accepted: string | null;
    try {
      accepted = await this.redis.set(
        nonce,
        '1',
        'PX',
        SERVICE_WINDOW_MS * 2 + 1000,
        'NX',
      );
    } catch {
      throw new ServiceUnavailableException(
        'Service authentication unavailable',
      );
    }
    if (accepted !== 'OK')
      throw new UnauthorizedException('Service request already received');
  }
  async request<T = any>(
    target: string,
    value: unknown,
    signal?: AbortSignal,
    timeoutMs = 20000,
  ): Promise<T> {
    if (this.active >= 8)
      throw new ServiceUnavailableException('Service request capacity reached');
    const body = Buffer.from(JSON.stringify(value));
    if (
      body.length > SERVICE_BODY_LIMIT ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 120000 ||
      !target.startsWith('/') ||
      target.startsWith('//')
    )
      throw new Error('Invalid service request');
    this.active++;
    const bounded = AbortSignal.any([
      AbortSignal.timeout(timeoutMs),
      ...(signal ? [signal] : []),
    ]);
    try {
      const response = await fetch(`${this.config.origin}${target}`, {
        method: 'POST',
        body,
        redirect: 'error',
        signal: bounded,
        headers: {
          'content-type': 'application/json',
          ...this.headers('POST', target, body),
        },
      });
      const chunks: Buffer[] = [];
      let size = 0;
      if (!response.body) throw new Error();
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { value: part, done } = await reader.read();
          if (done) break;
          size += part.length;
          if (size > SERVICE_BODY_LIMIT) throw new Error();
          chunks.push(Buffer.from(part));
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!response.ok) {
        if ([400, 401, 403, 404, 409, 413, 429].includes(response.status))
          throw new HttpException('Service request refused', response.status);
        throw new ServiceUnavailableException(
          'Service temporarily unavailable',
        );
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        'Service request interrupted; retry the same operation',
      );
    } finally {
      this.active--;
    }
  }
}
