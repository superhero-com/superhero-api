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
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ShortsDatabaseService } from './shorts-database.service';
import {
  LikeSponsorConfig,
  SHORTS_LIKE_SPONSOR_CONFIG,
} from './shorts-like-sponsorship.config';

/** Durable sponsorship journal in the API database; legacy queue roles remain supported. */
@Injectable()
export class ShortsLikeSponsorshipRepository
  implements OnModuleInit, OnModuleDestroy
{
  private db?: DataSource;
  constructor(
    @Inject(SHORTS_LIKE_SPONSOR_CONFIG) readonly config: LikeSponsorConfig,
    @Optional() private readonly availability?: ShortsAvailabilityService,
    @Optional() private readonly apiDb?: ShortsDatabaseService,
  ) {}
  async onModuleInit() {
    if (this.config.storage === 'api') return;
    await shortsStartup(
      this.availability,
      'ShortsLikeSponsorshipRepositoryService',
      async () => {
        if (!this.config.release) return;
        this.db = new DataSource({
          type: 'postgres',
          url: this.config.databaseUrl,
          entities: [],
          migrations: [],
          synchronize: false,
          logging: false,
          poolSize: 2,
          extra: {
            max: 2,
            connectionTimeoutMillis: 1000,
            statement_timeout: 10000,
            lock_timeout: 3000,
            idle_in_transaction_session_timeout: 15000,
          },
        });
        await this.db.initialize();
        const binding = await this.call('verify');
        if (binding.kind !== (this.config.keyJson ? 'signer' : 'api'))
          throw new Error('Wrong Like sponsorship queue role');
      },
    );
  }
  async initializeHosted() {
    const c = this.config;
    if (c.storage !== 'api' || !c.release || !this.apiDb?.isInitialized)
      throw new Error('API sponsorship database unavailable');
    await this.apiDb.transaction(async (db) => {
      const [{ authorized }] = await db.query(
        'SELECT shorts_api_like_sponsor_authorized(session_user) AS authorized',
      );
      if (!authorized)
        throw new Error('API sponsorship database authority required');
      const runtime = await db.query(
        'SELECT source_hash FROM shorts_runtime WHERE network=$1 AND contract=$2 FOR UPDATE',
        [c.release.network, c.release.contract],
      );
      if (
        runtime.length !== 1 ||
        runtime[0].source_hash !== c.release.sourceHash
      )
        throw new Error('API sponsorship runtime mismatch');
      await db.query(
        `INSERT INTO shorts_like_sponsor_accounts(network,payer,policy,paused)
        VALUES($1,$2,$3::jsonb,false) ON CONFLICT DO NOTHING`,
        [c.release.network, c.payer, JSON.stringify(c.policy)],
      );
      const [account] = await db.query(
        'SELECT policy=$3::jsonb AS matches FROM shorts_like_sponsor_accounts WHERE network=$1 AND payer=$2 FOR UPDATE',
        [c.release.network, c.payer, JSON.stringify(c.policy)],
      );
      if (!account?.matches)
        throw new Error(
          'Sponsorship policy changed; retain the journal and reconcile configuration',
        );
      await db.query(
        `INSERT INTO shorts_like_sponsor_deployments(network,contract,source_hash,payer)
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [c.release.network, c.release.contract, c.release.sourceHash, c.payer],
      );
      const [binding] = await db.query(
        'SELECT source_hash,payer FROM shorts_like_sponsor_deployments WHERE network=$1 AND contract=$2 FOR UPDATE',
        [c.release.network, c.release.contract],
      );
      if (
        binding?.payer !== c.payer ||
        binding?.source_hash !== c.release.sourceHash
      )
        throw new Error('Sponsorship deployment changed; retain the journal');
    });
    this.db = this.apiDb;
    const binding = await this.call('verify');
    if (binding.apiSponsorVersion !== 1 || binding.kind !== 'api')
      throw new Error('Apply the API sponsorship migration');
  }
  async onModuleDestroy() {
    if (this.config.storage !== 'api' && this.db?.isInitialized)
      await this.db.destroy();
  }
  async call(action: string, data: object = {}) {
    const c = this.config;
    if (!c.release || !this.db?.isInitialized)
      throw new ServiceUnavailableException('Like sponsorship is unavailable');
    try {
      const [row] = await this.db.query(
        this.config.storage === 'api'
          ? 'SELECT shorts_api_like_sponsorship($1,$2::jsonb) AS result'
          : 'SELECT shorts_like_sponsorship($1,$2::jsonb) AS result',
        [
          action,
          JSON.stringify({
            ...data,
            network: c.release.network,
            contract: c.release.contract,
            sourceHash: c.release.sourceHash,
            payer: c.payer,
            policy: c.policy,
            admissionEnabled: c.enabled,
            recovery: c.recovery === true,
          }),
        ],
      );
      return row.result;
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? error.code
          : undefined;
      if (code === 'SH400')
        throw new BadRequestException('Invalid Like sponsorship request');
      if (code === 'SH401')
        throw new ForbiddenException('Like sponsorship authority unavailable');
      if (code === 'SH409')
        throw new ConflictException(
          'Like sponsorship identity or lease changed',
        );
      if (code === 'SH503')
        throw new ServiceUnavailableException(
          'Like sponsorship is paused or its request queue is full',
        );
      throw error;
    }
  }
}
