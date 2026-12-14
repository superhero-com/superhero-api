import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  HttpCode,
  Injectable,
  Post,
  RawBodyRequest,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { IncomingMessage } from 'node:http';
import { ShortsDatabaseService } from './shorts-database.service';
import { ShortsAvailabilityService } from './shorts-availability.service';
import { ShortsServiceTransport } from './shorts-service-transport';
import { ShortsChainService } from './shorts-chain.service';
import { publishingDeployment } from './shorts-publisher.config';
import { PublishingDeployment } from './shorts-publication-boundary.service';
import {
  publicationTransaction,
  publishingPolicy,
} from './shorts-publication-transaction';

const fields: Record<string, string[]> = {
  verify: [],
  claim: ['id'],
  pause: [],
  resume: [],
  status: ['id', 'creator'],
  renew: ['id', 'token', 'fence'],
  release: ['id', 'token', 'fence'],
  authorize: ['id', 'token', 'fence'],
  persist: [
    'id',
    'token',
    'fence',
    'intent',
    'rawTransaction',
    'accountNonce',
    'height',
  ],
  settle: [
    'id',
    'token',
    'fence',
    'transactionHash',
    'blockHash',
    'height',
    'tipHeight',
    'result',
  ],
  reconcile: [
    'id',
    'token',
    'fence',
    'intent',
    'blockHash',
    'height',
    'tipHeight',
  ],
  expire: [
    'id',
    'token',
    'fence',
    'transactionHash',
    'blockHash',
    'height',
    'tipHeight',
    'accountNonce',
  ],
};

/** API-owned storage behind the same authenticated boundary as the media worker. */
@Injectable()
export class ShortsHttpPublisherCoordinator {
  private deployment?: Promise<PublishingDeployment>;
  private active = 0;
  constructor(
    private readonly db: ShortsDatabaseService,
    private readonly availability: ShortsAvailabilityService,
    private readonly chain: ShortsChainService,
  ) {}
  protected config() {
    return (this.deployment ||= publishingDeployment());
  }
  async run(request: any) {
    this.availability.assertAvailable();
    if (!this.db.isInitialized || this.active >= 8)
      throw new ServiceUnavailableException(
        'Publication coordinator unavailable',
      );
    if (
      !request ||
      typeof request !== 'object' ||
      Array.isArray(request) ||
      Object.keys(request).some(
        (key) =>
          ![
            'action',
            'scope',
            'sourceHash',
            'operator',
            'policy',
            'data',
          ].includes(key),
      ) ||
      typeof request.action !== 'string' ||
      !Object.hasOwn(fields, request.action) ||
      !request.data ||
      typeof request.data !== 'object' ||
      Array.isArray(request.data) ||
      Object.keys(request.data).some(
        (key) => !fields[request.action].includes(key),
      ) ||
      Buffer.byteLength(JSON.stringify(request)) > 65536
    )
      throw new BadRequestException('Invalid publication operation');
    this.active++;
    try {
      const deployment = await this.config();
      if (
        request.scope?.network !== deployment.scope.network ||
        request.scope?.contract !== deployment.scope.contract ||
        request.sourceHash !== deployment.sourceHash ||
        request.operator !== deployment.operator ||
        JSON.stringify(publishingPolicy(request.policy)) !==
          JSON.stringify(deployment.policy)
      )
        throw new ForbiddenException('Publication deployment mismatch');
      const data = { ...request.data };
      if (request.action === 'persist') {
        if (data.id !== data.intent?.id)
          throw new BadRequestException('Publication intent mismatch');
        const tx = publicationTransaction(
          data.rawTransaction,
          data.intent,
          deployment.scope.contract,
          deployment.operator,
          data.accountNonce,
          data.height,
          deployment.policy,
          deployment.scope.network,
        );
        Object.assign(data, {
          transactionHash: tx.hash,
          nonce: tx.nonce,
          ttl: tx.ttl,
          cost: tx.cost,
        });
      }
      if (
        request.action === 'resume' &&
        !(await this.chain.policy()).publishingEnabled
      )
        throw new ConflictException(
          'Enable contract publishing before resuming the queue',
        );
      const result = await this.db.transaction(async (db) => {
        await db.query(
          "SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='15s'",
        );
        const payload = JSON.stringify({
          ...data,
          ...deployment.scope,
          sourceHash: deployment.sourceHash,
          ...deployment.storage,
          operator: deployment.operator,
          policy: deployment.policy,
        });
        // Verify the migration and exact immutable account binding on every call.
        const [{ result: binding }] = await db.query(
          'SELECT shorts_http_publication($1,$2::jsonb) AS result',
          ['verify', payload],
        );
        if (binding?.httpPublisherVersion !== 1)
          throw new ServiceUnavailableException(
            'Apply the HTTP publisher migration',
          );
        if (request.action === 'verify') return binding;
        if (['pause', 'resume'].includes(request.action)) {
          await db.query(
            'UPDATE shorts_publishing_accounts SET paused=$3 WHERE network=$1 AND operator=$2',
            [
              deployment.scope.network,
              deployment.operator,
              request.action === 'pause',
            ],
          );
          return { paused: request.action === 'pause' };
        }
        const [{ result }] = await db.query(
          request.action === 'status'
            ? 'SELECT shorts_api_publication($1,$2::jsonb) AS result'
            : 'SELECT shorts_http_publication($1,$2::jsonb) AS result',
          [request.action, payload],
        );
        return result;
      });
      return { version: 1, result };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ForbiddenException ||
        error instanceof ConflictException ||
        error instanceof ServiceUnavailableException
      )
        throw error;
      const code = (error as { code?: string })?.code;
      if (code === 'SH400')
        throw new BadRequestException('Invalid publication operation');
      if (code === 'SH401')
        throw new ForbiddenException(
          'Publication authority or content approval unavailable',
        );
      if (code === 'SH409')
        throw new ConflictException('Publication identity or lease changed');
      throw new ServiceUnavailableException(
        'Publication operation unavailable; reconcile before retrying',
      );
    } finally {
      this.active--;
    }
  }
}

@Controller('shorts/internal/publisher/v1')
export class ShortsHttpPublisherController {
  constructor(
    private readonly coordinator: ShortsHttpPublisherCoordinator,
    private readonly transport: ShortsServiceTransport,
  ) {}
  @Post('operations')
  @HttpCode(200)
  async operation(
    @Body() body: unknown,
    @Req() req: RawBodyRequest<IncomingMessage>,
  ) {
    await this.transport.authenticate(req);
    return this.coordinator.run(body);
  }
}
