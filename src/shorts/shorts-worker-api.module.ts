import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  HttpCode,
  Injectable,
  Logger,
  Module,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  Post,
  RawBodyRequest,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { IncomingMessage } from 'node:http';
import { DataSource } from 'typeorm';
import { ShortsDatabaseModule } from './shorts-database.module';
import { ShortsDatabaseService } from './shorts-database.service';
import { loadShortsRelease, ShortsRelease } from './shorts-release';
import { shortsApiCoordinatorCredentials } from './shorts-api-coordinator.config';
import { ShortsServiceModule } from './shorts-service.module';
import { ShortsServiceTransport } from './shorts-service-transport';
import { ShortsAvailabilityService } from './shorts-availability.service';

const actions = new Set([
  'verify',
  'pulse',
  'stop',
  'claim',
  'heartbeat',
  'fail',
  'defer',
  'complete',
]);

/** Handles authenticated media requests using a restricted login to the API's own database. */
@Injectable()
export class ShortsApiCoordinator implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ShortsApiCoordinator.name);
  private ready = false;
  private pool?: ShortsDatabaseService;
  private release!: ShortsRelease;
  constructor(
    private readonly primary: ShortsDatabaseService,
    @Optional() private readonly availability?: ShortsAvailabilityService,
  ) {}
  async onModuleInit() {
    try {
      await this.initialize();
      this.ready = true;
    } catch {
      this.ready = false;
      this.availability?.disable();
      await this.pool?.onModuleDestroy().catch(() => {});
      this.pool = undefined;
      this.logger.warn(
        'Shorts disabled: check SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON, login enrollment in the API database and worker migrations, then restart. The API will continue; Shorts operations return 503',
      );
    }
  }
  private async initialize() {
    const credentials = shortsApiCoordinatorCredentials();
    const options = this.primary.options;
    if (
      options.type !== 'postgres' ||
      options.replication ||
      options.url ||
      credentials.username === options.username
    )
      throw new Error(
        'API coordinator requires a dedicated enrolled login in the API database',
      );
    this.release = await loadShortsRelease();
    const pool = new ShortsDatabaseService(
      new DataSource({
        ...options,
        username: credentials.username,
        password: credentials.password,
      }),
      {
        concurrency: 4,
        connectMs: 1000,
        statementMs: 15000,
        lockMs: 5000,
        operationMs: 18000,
      },
    );
    this.pool = pool;
    await pool.onModuleInit();
    const [{ result }] = await pool.query(
      'SELECT shorts_media_worker($1,$2::jsonb) AS result',
      ['verify', JSON.stringify(this.scope())],
    );
    if (
      result?.httpOperationsVersion !== 1 ||
      result?.capacityDeferVersion !== 1
    )
      throw new Error('Apply the Shorts HTTP worker migration');
    const [{ ready }] = await pool.query(`SELECT EXISTS(
        SELECT FROM pg_catalog.pg_proc boundary
        JOIN pg_catalog.pg_class jobs ON jobs.relnamespace=boundary.pronamespace AND jobs.relname='shorts_ingestion'
        JOIN pg_catalog.pg_trigger guard ON guard.tgrelid=jobs.oid
        JOIN pg_catalog.pg_proc enforcement ON enforcement.oid=guard.tgfoid
        WHERE boundary.oid=pg_catalog.to_regprocedure('shorts_media_worker(text,jsonb)')
          AND guard.tgname='shorts_processing_capacity' AND guard.tgenabled IN ('O','A') AND guard.tgtype=23
          AND enforcement.pronamespace=boundary.pronamespace AND enforcement.proname='shorts_processing_capacity'
      ) AS ready`);
    if (!ready)
      throw new Error('Apply the Shorts processing-capacity migration');
  }
  private scope() {
    return {
      network: this.release.network,
      contract: this.release.contract,
      sourceHash: this.release.sourceHash,
    };
  }
  async run(request: any) {
    this.availability?.assertAvailable();
    if (!this.ready || !this.pool?.isInitialized)
      throw new ServiceUnavailableException('Shorts media worker unavailable');
    if (
      !request ||
      typeof request !== 'object' ||
      Array.isArray(request) ||
      !/^[a-f0-9-]{36}$/.test(request.operationId || '') ||
      !(actions.has(request.action) || request.action === 'status') ||
      !request.data ||
      typeof request.data !== 'object' ||
      Array.isArray(request.data) ||
      Object.entries(this.scope()).some(
        ([key, value]) => request.data[key] !== value,
      ) ||
      Buffer.byteLength(JSON.stringify(request)) > 262144
    )
      throw new BadRequestException('Invalid worker operation');
    try {
      const [{ result }] = await this.pool.query(
        'SELECT shorts_media_worker($1,$2::jsonb) AS result',
        [
          request.action === 'status' ? 'operation-status' : 'operation',
          JSON.stringify({
            ...this.scope(),
            ...request,
            data: { ...request.data, ...this.scope() },
          }),
        ],
      );
      return { version: 1, result };
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? error.code
          : undefined;
      if (code === 'SH401')
        throw new ForbiddenException('Worker authority unavailable');
      if (code === 'SH409')
        throw new ConflictException('Operation conflicts or lease expired');
      if (code === 'SH400')
        throw new BadRequestException('Invalid worker operation');
      throw new ServiceUnavailableException(
        'Worker operation unavailable; retry the same operation',
      );
    }
  }
  async onModuleDestroy() {
    this.ready = false;
    await this.pool?.onModuleDestroy();
  }
}

@Controller('shorts/internal/worker/v1')
export class ShortsWorkerApiController {
  constructor(
    private readonly coordinator: ShortsApiCoordinator,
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

@Module({
  imports: [ShortsDatabaseModule, ShortsServiceModule],
  providers: [ShortsApiCoordinator],
  controllers: [ShortsWorkerApiController],
})
export class ShortsWorkerApiModule {}
