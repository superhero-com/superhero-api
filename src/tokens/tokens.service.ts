import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import camelcaseKeysDeep from 'camelcase-keys-deep';
import {
  EntityManager,
  Equal,
  FindOptionsWhere,
  In,
  IsNull,
  MoreThan,
  Not,
  Or,
  Raw,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';

import { AePricingService } from '@/ae-pricing/ae-pricing.service';
import { AeSdkService } from '@/ae/ae-sdk.service';
import { CommunityFactoryService } from '@/ae/community-factory.service';
import { isAeContractAddress } from '@/common/validation/request-validation';
import {
  ACTIVE_NETWORK,
  BCL_FUNCTIONS,
  TOKEN_LIST_ELIGIBILITY_CONFIG,
  TRENDING_SCORE_CONFIG,
} from '@/configs';
import {
  fetchJson,
  FetchJsonHttpError,
  resolveMiddlewareNextUrl,
} from '@/utils/common';
import { runWithDatabaseIssueLogging } from '@/utils/database-issue-logging';
import { ITransaction } from '@/utils/types';
import { Contract, ContractMethodsBase, Encoded } from '@aeternity/aepp-sdk';
import { InjectQueue } from '@nestjs/bull';
import { CommunityFactory, initTokenSale, TokenSale } from 'bctsl-sdk';
import BigNumber from 'bignumber.js';
import { Queue } from 'bull';
import { LRUCache } from 'lru-cache';
import moment from 'moment';
import { TokenHolder } from './entities/token-holders.entity';
import { TokenEligibilityCounts } from './entities/token-eligibility-counts.entity';
import { TokenTradeEligibilityCounts } from './entities/token-trade-eligibility-counts.entity';
import {
  Token,
  UNRANKED_TOKEN_RANK,
  withoutHolderSyncColumns,
} from './entities/token.entity';
import {
  PULL_TOKEN_INFO_QUEUE,
  UPDATE_TRENDING_SCORES_QUEUE,
} from './queues/constants';
import { TokenWebsocketGateway } from './token-websocket.gateway';
import { Transaction } from '@/transactions/entities/transaction.entity';
import { Post } from '@/social/entities/post.entity';
import { buildTokenMentionExistsSql } from '@/social/utils/token-mentions-sql.util';
import { normalizeTokenSymbol } from './utils/token-symbol.util';
import { visibleTokenRank } from './utils/token-rank.util';
import type { IPullTokenInfoQueue } from './queues/pull-token-info.queue';
import { TokenRefreshStateService } from './services/token-refresh-state.service';

export type TokenLiveState = Partial<{
  price: BigNumber;
  sell_price: BigNumber;
  total_supply: BigNumber;
  market_cap: BigNumber;
  address: string;
  name: string;
  symbol: string;
  beneficiary_address: string;
  bonding_curve_address: string;
  owner_address: string;
  dao_balance: BigNumber;
  price_data: any;
  sell_price_data: any;
  market_cap_data: any;
}>;

/**
 * Chain reads whose failure the live state hides. Every one but `contract`
 * stores a zero in place of the real value (meta_info zeroes dao_balance).
 */
export type TokenLiveRead =
  'contract' | 'total_supply' | 'price' | 'sell_price' | 'meta_info';

export interface TokenLiveStateRead {
  data: TokenLiveState;
  failedReads: TokenLiveRead[];
}

type TokenContracts = {
  instance?: TokenSale;
  tokenContractInstance?: Contract<ContractMethodsBase>;
  token?: Token;
  lastUsedAt?: number;
};

interface TrendingSignalMetric {
  raw: number;
  cap: number;
  normalized: number;
}

interface TrendingMetrics {
  window_hours: number;
  last_activity_at: Date | null;
  last_trade_at: Date | null;
  last_social_activity_at: Date | null;
  age_hours_since_last_activity: number;
  decay_multiplier: number;
  trading_signals: {
    active_wallets: TrendingSignalMetric;
    buy_count: TrendingSignalMetric;
    sell_count: TrendingSignalMetric;
    volume_ae: TrendingSignalMetric;
  };
  social_signals: {
    mention_posts: TrendingSignalMetric;
    mention_comments: TrendingSignalMetric;
    unique_authors: TrendingSignalMetric;
    tips_count: TrendingSignalMetric;
    tips_amount_ae: TrendingSignalMetric;
    reads: TrendingSignalMetric;
  };
  component_scores: {
    trading: number;
    social: number;
    pre_decay: number;
  };
  trending_score: {
    formula: string;
    result: number;
    pre_decay: number;
  };
}

export interface TokenTrendingEligibilityBreakdown {
  sale_address: string;
  symbol: string;
  holders_count: number;
  post_count: number;
  stored_post_count: number;
  content_post_count: number;
  trade_count: number;
  thresholds: {
    min_holders: number;
    min_posts: number;
    min_trades: number;
  };
  passes: {
    holders: boolean;
    posts: boolean;
    trades: boolean;
    eligible: boolean;
  };
}

interface TokenHoldersProjection {
  expectedToken: FindOptionsWhere<Token>;
  write: (manager: EntityManager, aex9Address: string) => Promise<void>;
}

export class RetryableTokenHoldersSyncError extends Error {
  constructor(
    message: string,
    readonly retryDelayMs = 60_000,
  ) {
    super(message);
    this.name = 'RetryableTokenHoldersSyncError';
  }
}

@Injectable()
export class TokensService {
  private readonly logger = new Logger(TokensService.name);
  private readonly holderLoadRetryMaxAttempts = 3;
  private readonly contractCallTimeoutMs = Number(
    process.env.TOKEN_CONTRACT_CALL_TIMEOUT_MS || 30_000,
  );
  private readonly contractNotPresentMaxAttempts = Number(
    process.env.TOKEN_CONTRACT_NOT_PRESENT_MAX_ATTEMPTS || 4,
  );
  private readonly contractNotPresentRetryDelayMs = Number(
    process.env.TOKEN_CONTRACT_NOT_PRESENT_RETRY_DELAY_MS || 750,
  );
  private readonly maxHoldersPages = Number(
    process.env.TOKEN_HOLDERS_MAX_PAGES || 300,
  );
  // 4 bound columns per holder row: one upsert statement tops out at ~16k rows
  // against Postgres's 65,535-bind limit, while maxHoldersPages admits 30k.
  private readonly holderUpsertChunkRows = 5000;
  // 2-arg advisory keyspace, disjoint from the 1-arg keys held by
  // DexSchemaBootstrapService (4019283746), DexSyncService (4019283747) and
  // DeviceChallengeService (0x6e636861). The second key is
  // hashtext(aex9_address), so holder syncs serialise per token, not globally.
  private static readonly HOLDER_SYNC_LOCK_NS = 0x746b686c; // 'tkhl'
  private static readonly MAX_CACHED_CONTRACTS = 200;
  // The wallet looks up the contract of each DEX, allowance and token-sale call
  // it signs; values are expiry times.
  private static readonly NON_SALE_CONTRACT_TTL_MS = 60 * 60 * 1000;
  private readonly nonSaleContracts = new LRUCache<string, number>({
    max: 10_000,
  });
  // A middleware outage adds at most this to a lookup before its fallback.
  private static readonly LOOKUP_MDW_DEADLINE_MS = 3_000;
  // What createTokenFromRawTransaction takes from the create tx, besides
  // created_at.
  private static readonly CREATE_TX_FIELDS = [
    'dao_address',
    'factory_address',
    'collection',
    'creator_address',
    'name',
    'symbol',
    'create_tx_hash',
  ] as const;
  // The order and total lag up to 15 s. Each page re-reads its rows, so
  // prices, ranks and unlisting stay live.
  private static readonly RANK_ORDER_TTL_MS = 15_000;
  // A load stuck on a dead connection must not hold every later request.
  private static readonly RANK_ORDER_LOAD_DEADLINE_MS = 30_000;
  // Deeper pages query directly.
  private static readonly RANK_ORDER_DEPTH = 1_000;
  // factory_address and collection are free-form, so keys are capped.
  private static readonly RANK_ORDER_MAX_KEYS = 64;
  private readonly rankOrderCache = new Map<
    string,
    { order: Promise<{ ids: string[]; total: number }>; expiresAt: number }
  >();
  // Name misses share one page of factory calls; after this it is revalidated
  // by its newest hash, a 6 KB request instead of 570 KB.
  private static readonly FACTORY_CALLS_REUSE_MS = 10_000;
  private factoryCallsPage: {
    factory: string;
    newestHash: string | undefined;
    transactions: any[];
    checkedAt: number;
  } | null = null;
  private factoryCallsLoad: {
    factory: string;
    load: Promise<any[]>;
  } | null = null;
  contracts: Record<Encoded.ContractAddress, TokenContracts> = {};
  totalTokens = 0;
  constructor(
    @InjectRepository(Token)
    private tokensRepository: Repository<Token>,

    @InjectRepository(TokenHolder)
    private tokenHoldersRepository: Repository<TokenHolder>,

    @InjectRepository(Transaction)
    private transactionsRepository: Repository<Transaction>,

    @InjectRepository(Post)
    private postsRepository: Repository<Post>,

    @InjectRepository(TokenEligibilityCounts)
    private tokenEligibilityCountsRepository: Repository<TokenEligibilityCounts>,

    @InjectRepository(TokenTradeEligibilityCounts)
    private tokenTradeEligibilityCountsRepository: Repository<TokenTradeEligibilityCounts>,

    private aeSdkService: AeSdkService,

    private tokenWebsocketGateway: TokenWebsocketGateway,

    private aePricingService: AePricingService,

    private communityFactoryService: CommunityFactoryService,

    @InjectQueue(PULL_TOKEN_INFO_QUEUE)
    private readonly pullTokenInfoQueue: Queue,

    @InjectQueue(UPDATE_TRENDING_SCORES_QUEUE)
    private readonly updateTrendingScoresQueue: Queue,

    private readonly tokenRefreshState: TokenRefreshStateService,
  ) {
    this.init();
  }

  factoryContract: CommunityFactory;
  async init() {
    // await this.findAndRemoveDuplicatedTokensBaseSaleAddress();
  }

  async findAndRemoveDuplicatedTokensBaseSaleAddress() {
    // remove all the tokens where sale_address is null
    await this.tokensRepository.delete({
      sale_address: IsNull(),
    });

    const duplicateDeleteBatchSize = 500;
    let deletedRows = 0;
    do {
      const result = await this.tokensRepository.query(
        `
          WITH duplicate_rows AS (
            SELECT ctid
            FROM (
              SELECT
                ctid,
                ROW_NUMBER() OVER (
                  PARTITION BY sale_address
                  ORDER BY created_at ASC NULLS LAST, ctid ASC
                ) AS row_number
              FROM token
              WHERE sale_address IS NOT NULL
            ) duplicated_tokens
            WHERE duplicated_tokens.row_number > 1
            LIMIT $1
          )
          DELETE FROM token
          WHERE ctid IN (SELECT ctid FROM duplicate_rows)
          RETURNING ctid
        `,
        [duplicateDeleteBatchSize],
      );
      deletedRows = Array.isArray(result) ? result.length : 0;
    } while (deletedRows === duplicateDeleteBatchSize);
  }

  findAll(limit = 1000, offset = 0): Promise<Token[]> {
    return this.tokensRepository.find({ take: limit, skip: offset });
  }

  async update(token: Token, data): Promise<Token> {
    await this.tokensRepository.update(token.sale_address, data);
    return this.findByAddress(token.sale_address, true);
  }

  async findById(sale_address: string): Promise<Token | null> {
    return this.tokensRepository.findOneBy({ sale_address });
  }

  /** With `collection`, only that collection's token or one with none. */
  async findByNameOrSymbol(name: string, collection?: string) {
    const query = this.tokensRepository.createQueryBuilder('token');
    if (collection !== undefined) {
      return query
        .where('(token.name = :name OR token.symbol = :name)', {
          name: normalizeTokenSymbol(name),
        })
        .andWhere(
          '(token.collection = :collection OR token.collection IS NULL)',
          { collection },
        )
        .getOne();
    }
    return query
      .where('token.name = :name', { name: normalizeTokenSymbol(name) })
      .orWhere('token.symbol = :name', { name: normalizeTokenSymbol(name) })
      .getOne();
  }

  /** `withoutRank: true` returns the plain row, without `performance`. */
  async findByAddress(
    address: string,
    withoutRank = false,
  ): Promise<Token | null> {
    const token = await this.tokensRepository
      .createQueryBuilder('token')
      // Addresses are base58 and case-significant, so they stay exact. Names and
      // symbols are the on-chain community name, which the collections only ever
      // permit in uppercase (A-Z, А-Я) or a caseless script — so folding the
      // *input* makes `/tokens/привет` resolve like `/tokens/ПРИВЕТ` while still
      // hitting the btree indexes on name/symbol (UPPER(column) would not).
      .where('token.address = :address', { address })
      .orWhere('token.sale_address = :address', { address })
      .orWhere('token.name = :symbol', {
        symbol: normalizeTokenSymbol(address),
      })
      .orWhere('token.symbol = :symbol', {
        symbol: normalizeTokenSymbol(address),
      })
      // Collections can share a name; the oldest token keeps it.
      .orderBy('token.created_at', 'ASC')
      .addOrderBy('token.sale_address', 'ASC')
      .getOne();

    if (!token) {
      return null;
    }

    if (withoutRank) {
      return token;
    }

    const [row] = await this.tokensRepository.query(
      `SELECT
        (SELECT row_to_json(token_performance.*) FROM token_performance WHERE sale_address = $1) AS performance,
        (SELECT rank FROM token_rank WHERE sale_address = $1) AS rank`,
      [token.sale_address],
    );
    return {
      ...token,
      rank: visibleTokenRank({ rank: row?.rank, unlisted: token.unlisted }),
      performance: row?.performance ?? null,
    } as Token & { rank: number; performance: unknown };
  }

  findOne(sale_address: string): Promise<Token | null> {
    return this.tokensRepository.findOneBy({ sale_address });
  }

  /** `undefined` when nothing was stored. */
  async syncTokenPrice(token: Token): Promise<TokenLiveStateRead | undefined> {
    try {
      const read = await this.readTokenLiveState(token);

      await this.tokensRepository.update(token.sale_address, read.data as any);

      this.tokenWebsocketGateway?.handleTokenUpdated({
        sale_address: token.sale_address,
        data: read.data,
      });
      return read;
    } catch (error) {
      return undefined;
    }
  }

  /**
   * For the indexer: an unknown address waits for a just-created sale. HTTP
   * callers use lookupToken.
   */
  async getToken(address: string, withoutRank = false): Promise<Token> {
    const existingToken = await this.findByAddress(address, withoutRank);

    if (existingToken) {
      return existingToken;
    }

    if (!address.startsWith('ct_')) {
      // find by name or symbol TODO:
      return this.pullLatestCreatedTokensByNameOrSymbol(address);
    }

    return this.createToken(address as Encoded.ContractAddress, withoutRank);
  }

  /**
   * getToken for HTTP callers: an unknown address costs one middleware request
   * instead of the indexer's wait for a new sale (~16 node requests, ~9 s).
   * The indexer keeps getToken, where a null would drop a trade.
   */
  async lookupToken(address: string, withoutRank = false): Promise<Token> {
    const existingToken = await this.findByAddress(address, withoutRank);
    if (existingToken) {
      return existingToken;
    }

    if (!address.startsWith('ct_')) {
      return this.pullLatestCreatedTokensByNameOrSymbol(address);
    }
    if (
      !isAeContractAddress(address) ||
      (this.nonSaleContracts.get(address) ?? 0) > Date.now()
    ) {
      return null;
    }

    const saleAddress = address as Encoded.ContractAddress;
    let createTx: any;
    try {
      const factory = await this.communityFactoryService.getCurrentFactory();
      createTx = await this.readFactoryCreateTx(saleAddress, factory.address, {
        failFast: true,
      });
    } catch {
      return this.createToken(saleAddress, withoutRank);
    }
    // Unknown, or a sale the middleware has not indexed yet.
    if (createTx === undefined) {
      return null;
    }
    if (createTx === null) {
      this.nonSaleContracts.set(
        address,
        Date.now() + TokensService.NON_SALE_CONTRACT_TTL_MS,
      );
      return null;
    }
    return this.createToken(saleAddress, withoutRank);
  }

  async getTokenAex9Address(token: Token | null | undefined): Promise<string> {
    if (!token?.sale_address) {
      return null;
    }

    if (token.address) {
      return token.address;
    }
    const contracts = await this.getTokenContractsBySaleAddress(
      token.sale_address as Encoded.ContractAddress,
    );
    const instance = contracts?.instance;
    if (!instance) {
      return null;
    }

    const priceData = await this.getTokeLivePrice(token);

    await this.tokensRepository.update(token.sale_address, priceData);

    return priceData.address;
  }

  async createToken(
    saleAddress: Encoded.ContractAddress,
    withoutRank = false,
  ): Promise<Token | null> {
    if (!saleAddress?.startsWith('ct_')) {
      this.logger.error(
        'saleAddress is not a valid token address',
        saleAddress,
      );
      return null;
    }
    const contracts = await this.getTokenContractsBySaleAddress(saleAddress);

    if (!contracts?.instance) {
      return null;
    }

    const { instance } = contracts;

    const [tokenMetaInfo] = await Promise.all([
      instance.metaInfo().catch(() => {
        return { token: {} };
      }),
    ]);

    const tokenData: any = {
      sale_address: saleAddress,
      ...(tokenMetaInfo?.token || {}),
    };

    if (!tokenData.name) {
      return null;
    }

    // prevent duplicate tokens
    const existingToken = await this.findByAddress(saleAddress, withoutRank);
    if (existingToken) {
      return existingToken;
    }

    // Must run before the delete below: anyone can deploy a contract with the
    // sale interface and a real token's name.
    const createTx = await this.findFactoryCreateTx(saleAddress);
    if (!createTx) {
      this.logger.warn(`createToken->not_from_factory:: ${saleAddress}`);
      return null;
    }
    // The indexer creates most tokens through here, not the raw-tx creators.
    tokenData.dao_address = createTx.tx.return.value[0]?.value;
    tokenData.create_tx_hash = createTx.hash;
    // Without it, the row clashes with a same-name token of any collection.
    tokenData.collection = createTx.tx.arguments?.[0]?.value;

    // prevent duplicate tokens by symbol, within the collection only (see
    // storeCreateTransaction)
    if (tokenData?.symbol) {
      await this.tokensRepository.delete({
        symbol: tokenData.symbol,
        name: tokenData.name,
        sale_address: Not(saleAddress),
        collection: Or(Equal(tokenData.collection), IsNull()),
      });
    }

    // Use upsert to handle race conditions where token might be created concurrently.
    // Do not use skipUpdateIfNoValuesChanged because Token has json columns and
    // PostgreSQL cannot compare json values with "=" during that optimization.
    await this.tokensRepository.upsert(tokenData, {
      conflictPaths: ['sale_address'],
    });
    // No holders sync here, and the daily replay may find the row already
    // matching its create tx, so only the mark gets it fully read.
    await this.markForRefresh(saleAddress);
    const newToken = await this.findByAddress(saleAddress, true);
    if (!newToken) {
      throw new Error(
        `Failed to create or retrieve token for sale address: ${saleAddress}`,
      );
    }
    await this.updateTokenMetaDataFromCreateTx(
      newToken,
      camelcaseKeysDeep(createTx),
    );
    await this.syncTokenPrice(newToken);

    return this.findByAddress(newToken.sale_address, withoutRank);
  }

  /**
   * The create_community call on the current factory that returned
   * `saleAddress`, or null when the contract came from anywhere else. Throws
   * when the middleware can't answer.
   */
  private async findFactoryCreateTx(saleAddress: Encoded.ContractAddress) {
    const factory = await this.communityFactoryService.getCurrentFactory();
    const maxRetries = 3;
    const retryDelay = 5000; // 5 seconds

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const createTx = await this.readFactoryCreateTx(
        saleAddress,
        factory.address,
      );
      if (createTx !== undefined) {
        return createTx;
      }

      this.logger.warn(
        `findFactoryCreateTx->not_indexed:: ${saleAddress}, attempt ${attempt}/${maxRetries}`,
      );
      if (attempt < maxRetries) {
        await this.sleep(retryDelay);
      }
    }

    throw new Error(
      `for sale address:${saleAddress}, failed to load the create transaction`,
    );
  }

  /**
   * One try of findFactoryCreateTx: undefined while not indexed yet. failFast
   * skips fetchJson's retries and bounds both requests, for a caller with a
   * fallback.
   */
  private async readFactoryCreateTx(
    saleAddress: Encoded.ContractAddress,
    factoryAddress: string,
    { failFast = false } = {},
  ) {
    const options = failFast
      ? { signal: AbortSignal.timeout(TokensService.LOOKUP_MDW_DEADLINE_MS) }
      : undefined;
    let response: any;
    try {
      const contractInfo = await fetchJson(
        `${ACTIVE_NETWORK.middlewareUrl}/v2/contracts/${saleAddress}`,
        options,
        failFast,
      );
      if (contractInfo?.source_tx_hash) {
        response = await fetchJson(
          `${ACTIVE_NETWORK.middlewareUrl}/v3/transactions/${contractInfo.source_tx_hash}`,
          options,
          failFast,
        );
      }
    } catch (error) {
      // The node can serve a new sale before the middleware has indexed it.
      if (!(error instanceof FetchJsonHttpError && error.status === 404)) {
        throw error;
      }
    }

    const tx = response?.tx;
    if (!tx) {
      return undefined;
    }
    // A directly deployed contract's source tx names the contract itself
    // as contract_id, so require the factory call that returned this sale.
    const isFactoryCreate =
      tx.type === 'ContractCallTx' &&
      tx.contract_id === factoryAddress &&
      tx.function === BCL_FUNCTIONS.create_community &&
      tx.return_type === 'ok' &&
      tx.return?.value?.[1]?.value === saleAddress;
    return isFactoryCreate ? response : null;
  }

  async getTokenContracts(token: Token) {
    return this.getTokenContractsBySaleAddress(
      token.sale_address as Encoded.ContractAddress,
    );
  }

  private evictStalestContract(): void {
    const keys = Object.keys(this.contracts);
    if (keys.length <= TokensService.MAX_CACHED_CONTRACTS) return;
    let oldestKey = keys[0];
    let oldestTime = this.contracts[oldestKey]?.lastUsedAt ?? 0;
    for (const key of keys) {
      const t = this.contracts[key]?.lastUsedAt ?? 0;
      if (t < oldestTime) {
        oldestTime = t;
        oldestKey = key;
      }
    }
    delete this.contracts[oldestKey];
  }

  async getTokenContractsBySaleAddress(
    saleAddress: Encoded.ContractAddress,
  ): Promise<TokenContracts | undefined> {
    if (this.contracts[saleAddress] && this.contracts[saleAddress].instance) {
      this.contracts[saleAddress].lastUsedAt = Date.now();
      return this.contracts[saleAddress];
    }

    for (
      let attempt = 1;
      attempt <= this.contractNotPresentMaxAttempts;
      attempt++
    ) {
      try {
        const { instance } = await initTokenSale(
          this.aeSdkService.sdk,
          saleAddress,
        );
        const tokenContractInstance = await instance?.tokenContractInstance();

        this.contracts[saleAddress] = {
          ...(this.contracts[saleAddress] || {}),
          instance,
          tokenContractInstance,
          lastUsedAt: Date.now(),
        };
        this.evictStalestContract();

        return this.contracts[saleAddress];
      } catch (error: any) {
        const isNotPresent = this.isContractNotPresentError(error);
        const hasRetry =
          isNotPresent && attempt < this.contractNotPresentMaxAttempts;
        const isUnsupportedSaleContractError =
          error?.name === 'BytecodeMismatchError' ||
          error?.message?.includes(
            'Contract ACI do not correspond to the bytecode deployed on the chain',
          ) ||
          error?.message?.includes('Trying to call undefined function') ||
          error?.message?.includes('function name: sale_type');

        if (isUnsupportedSaleContractError) {
          this.logger.warn(
            `getTokenContractsBySaleAddress->unsupported:: ${saleAddress} (${error.message})`,
          );
          return undefined;
        }

        if (hasRetry) {
          const delayMs = this.contractNotPresentRetryDelayMs * attempt;
          this.logger.warn(
            `getTokenContractsBySaleAddress->not_present:: ${saleAddress}, attempt ${attempt}/${this.contractNotPresentMaxAttempts}, retrying in ${delayMs}ms`,
          );
          await this.sleep(delayMs);
          continue;
        }

        this.logger.error(
          `getTokenContractsBySaleAddress->error:: ${saleAddress}`,
          error,
          error.stack,
        );
        return undefined;
      }
    }

    return undefined;
  }

  async getTokeLivePrice(token: Token): Promise<TokenLiveState> {
    return (await this.readTokenLiveState(token)).data;
  }

  /**
   * The token's live state, plus the reads that failed and were filled with
   * zeros. A token with such a read is marked, so the daily refresh reads it
   * again whoever stores the zeros.
   */
  async readTokenLiveState(token: Token): Promise<TokenLiveStateRead> {
    const contract = await this.getTokenContracts(token);
    if (!contract) {
      return { data: {}, failedReads: ['contract'] };
    }
    const { instance, tokenContractInstance } = contract;
    const failed = new Set<TokenLiveRead>();

    const [total_supply, price, sell_price, metaInfo] = await Promise.all([
      tokenContractInstance
        .total_supply?.()
        .then((res) => new BigNumber(res.decodedResult))
        .catch((error) => {
          this.logger.error(
            `getTokeLivePrice->error:: total_supply`,
            token.sale_address,
            error,
            error.stack,
          );
          failed.add('total_supply');
          return new BigNumber(0);
        }),
      instance
        .price(1)
        .then((res: string) => new BigNumber(res || '0'))
        .catch(() => {
          failed.add('price');
          return new BigNumber(0);
        }),
      instance
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        .sellReturn?.('1' as string)
        .then((res: string) => new BigNumber(res || '0'))
        .catch(() => {
          failed.add('sell_price');
          return new BigNumber(0);
        }),
      instance.metaInfo().catch((error) => {
        this.logger.error(
          `getTokeLivePrice->error:: metaInfo`,
          token.sale_address,
          error,
          error.stack,
        );
        failed.add('meta_info');
        return { token: {} };
      }),
    ]);

    const market_cap = total_supply.multipliedBy(price);
    const aex9Address =
      metaInfo?.token?.address || tokenContractInstance?.$options.address;

    const [price_data, sell_price_data, market_cap_data, dao_balance] =
      await Promise.all([
        this.aePricingService.getPriceData(price),
        this.aePricingService.getPriceData(sell_price),
        this.aePricingService.getPriceData(market_cap),
        metaInfo?.beneficiary
          ? this.aeSdkService.sdk.getBalance(metaInfo.beneficiary)
          : Promise.resolve('0'),
      ]);

    const failedReads = (
      ['total_supply', 'price', 'sell_price', 'meta_info'] as const
    ).filter((read) => failed.has(read));
    if (failedReads.length) {
      await this.markForRefresh(token.sale_address);
    }

    return {
      data: {
        price,
        sell_price,
        sell_price_data,
        total_supply,
        price_data,
        market_cap,
        market_cap_data,
        address: aex9Address,
        name: metaInfo?.token?.name,
        symbol: metaInfo?.token?.symbol,
        beneficiary_address: metaInfo?.beneficiary,
        bonding_curve_address: metaInfo?.bondingCurve,
        owner_address: metaInfo?.owner,
        dao_balance: new BigNumber(dao_balance),
      },
      failedReads,
    };
  }

  /** Marks the token, so `changed` mode re-reads it. Never throws. */
  async markForRefresh(saleAddress: string): Promise<void> {
    try {
      await this.tokenRefreshState.mark([saleAddress]);
    } catch (error: any) {
      this.logger.error(`markForRefresh->error:: ${saleAddress}`, error?.stack);
    }
  }

  async updateTokenMetaDataFromCreateTx(
    token: Token,
    transaction: ITransaction,
  ): Promise<Encoded.ContractAddress> {
    const tokenData = {
      factory_address: transaction.tx?.contractId,
      creator_address: transaction.tx?.callerId,
      created_at: moment(transaction.microTime).toDate(),
    };
    if (transaction?.tx.arguments?.[0]?.value) {
      tokenData['collection'] = transaction?.tx.arguments[0].value;
    }
    await this.tokensRepository.update(token.sale_address, tokenData);

    return transaction.tx.contractId;
  }

  async queryTokensWithRanks(
    queryBuilder: SelectQueryBuilder<Token>,
    limit: number = 20,
    page: number = 1,
    orderBy: string = 'rank',
    orderDirection: 'ASC' | 'DESC' = 'ASC',
    // Only for lists that are the same for every viewer: a user's own tokens
    // must show a new token at once.
    { reuseRankOrder = false }: { reuseRankOrder?: boolean } = {},
  ) {
    const [filteredTokensQuery, parameters] =
      queryBuilder.getQueryAndParameters();

    if (orderBy === 'market_cap') {
      orderBy = 'rank';
      // reverse the order direction
      orderDirection = orderDirection === 'ASC' ? 'DESC' : 'ASC';
    }

    const offset = (page - 1) * limit;
    if (
      reuseRankOrder &&
      orderBy === 'rank' &&
      offset + limit <= TokensService.RANK_ORDER_DEPTH
    ) {
      return this.queryTokensByRankOrder(
        filteredTokensQuery,
        parameters,
        limit,
        page,
        orderDirection === 'DESC' ? 'DESC' : 'ASC',
      );
    }
    const pagedOrderClause = this.buildTokensOrderClause(
      'filtered_tokens',
      orderBy,
      orderDirection,
    );
    // paged_tokens carries the rank as current_rank: `token.*` still includes
    // the retired `token.rank` column until it is dropped.
    const resultOrderClause = this.buildTokensOrderClause(
      'paged_tokens',
      orderBy === 'rank' ? 'current_rank' : orderBy,
      orderDirection,
    );
    const sortColumns = this.tokensOrderColumns(orderBy)
      .map((column) =>
        column === 'rank'
          ? `COALESCE(token_rank.rank, ${UNRANKED_TOKEN_RANK}) AS rank`
          : `filtered.${column}`,
      )
      .join(', ');
    const rankJoin =
      orderBy === 'rank'
        ? 'LEFT JOIN token_rank ON token_rank.sale_address = filtered.sale_address'
        : '';
    const limitPlaceholder = `$${parameters.length + 1}`;
    const offsetPlaceholder = `$${parameters.length + 2}`;

    // The caller's query must select token.* (the sort keys come from it) and
    // filter `unlisted = false`; the page join re-checks the latter so a
    // caller that forgets it still can't list unlisted tokens. Only the sort
    // keys are materialized: the filter runs once for both the count and the
    // page (inlining it scans twice for filters like search), and full rows
    // are read for the page alone.
    const rankedQuery = `
      WITH filtered_tokens AS MATERIALIZED (
        SELECT filtered.sale_address, ${sortColumns}
        FROM (
          ${filteredTokensQuery}
        ) filtered
        ${rankJoin}
      ),
      filtered_count AS (
        SELECT COUNT(*)::int AS total_items
        FROM filtered_tokens
      ),
      paged_tokens AS (
        SELECT
          token.*,
          COALESCE(token_rank.rank, ${UNRANKED_TOKEN_RANK}) AS current_rank,
          row_to_json(token_performance.*) as performance
        FROM (
          SELECT filtered_tokens.sale_address
          FROM filtered_tokens
          ORDER BY ${pagedOrderClause}
          LIMIT ${limitPlaceholder}
          OFFSET ${offsetPlaceholder}
        ) page
        INNER JOIN token
          ON token.sale_address = page.sale_address
          AND token.unlisted = false
        LEFT JOIN token_performance ON token.sale_address = token_performance.sale_address
        LEFT JOIN token_rank ON token.sale_address = token_rank.sale_address
      )
      SELECT 
        paged_tokens.*,
        filtered_count.total_items
      FROM paged_tokens
      RIGHT JOIN filtered_count ON TRUE
      ORDER BY ${resultOrderClause}
    `;

    const rows = await this.tokensRepository.query(rankedQuery, [
      ...parameters,
      limit,
      offset,
    ]);
    const totalItems = Number(rows[0]?.total_items ?? 0);
    const totalPages = Math.ceil(totalItems / limit);
    const result = rows
      .filter((row) => row.sale_address !== null)
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      .map(({ total_items, current_rank, ...item }) => ({
        ...withoutHolderSyncColumns(item),
        rank: current_rank,
      }));

    return {
      items: result,
      meta: {
        currentPage: page,
        itemCount: result.length,
        itemsPerPage: limit,
        totalItems,
        totalPages,
      },
    };
  }

  // Same page as the query above, from a reused rank order: sorting the whole
  // filtered set by token_rank costs a join over every token.
  private async queryTokensByRankOrder(
    filteredTokensQuery: string,
    parameters: any[],
    limit: number,
    page: number,
    orderDirection: 'ASC' | 'DESC',
  ) {
    const { ids, total } = await this.getRankOrder(
      filteredTokensQuery,
      parameters,
      orderDirection,
    );
    const offset = (page - 1) * limit;
    const pageIds = ids.slice(offset, offset + limit);
    const rows = pageIds.length
      ? await this.tokensRepository.query(
          `SELECT
            token.*,
            COALESCE(token_rank.rank, ${UNRANKED_TOKEN_RANK}) AS current_rank,
            row_to_json(token_performance.*) as performance
          FROM unnest($1::varchar[]) WITH ORDINALITY AS page(sale_address, position)
          INNER JOIN token
            ON token.sale_address = page.sale_address
            AND token.unlisted = false
          LEFT JOIN token_performance ON token.sale_address = token_performance.sale_address
          LEFT JOIN token_rank ON token.sale_address = token_rank.sale_address
          ORDER BY page.position`,
          [pageIds],
        )
      : [];
    const items = rows.map(({ current_rank, ...item }) => ({
      ...withoutHolderSyncColumns(item),
      rank: current_rank,
    }));

    return {
      items,
      meta: {
        currentPage: page,
        itemCount: items.length,
        itemsPerPage: limit,
        totalItems: total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  private getRankOrder(
    filteredTokensQuery: string,
    parameters: any[],
    orderDirection: 'ASC' | 'DESC',
  ): Promise<{ ids: string[]; total: number }> {
    const key = JSON.stringify([
      filteredTokensQuery,
      parameters,
      orderDirection,
    ]);
    const cached = this.rankOrderCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.order;
    }

    const entry = {
      order: this.loadRankOrder(
        filteredTokensQuery,
        parameters,
        orderDirection,
      ),
      expiresAt: Date.now() + TokensService.RANK_ORDER_LOAD_DEADLINE_MS,
    };
    this.rankOrderCache.delete(key);
    if (this.rankOrderCache.size >= TokensService.RANK_ORDER_MAX_KEYS) {
      this.rankOrderCache.delete(this.rankOrderCache.keys().next().value);
    }
    this.rankOrderCache.set(key, entry);
    entry.order.then(
      () => {
        entry.expiresAt = Date.now() + TokensService.RANK_ORDER_TTL_MS;
      },
      () => {
        if (this.rankOrderCache.get(key) === entry) {
          this.rankOrderCache.delete(key);
        }
      },
    );
    return entry.order;
  }

  private async loadRankOrder(
    filteredTokensQuery: string,
    parameters: any[],
    orderDirection: 'ASC' | 'DESC',
  ): Promise<{ ids: string[]; total: number }> {
    const [row] = await this.tokensRepository.query(
      `WITH filtered_tokens AS MATERIALIZED (
        SELECT
          filtered.sale_address,
          COALESCE(token_rank.rank, ${UNRANKED_TOKEN_RANK}) AS rank
        FROM (
          ${filteredTokensQuery}
        ) filtered
        LEFT JOIN token_rank ON token_rank.sale_address = filtered.sale_address
      )
      SELECT
        (SELECT COUNT(*)::int FROM filtered_tokens) AS total_items,
        ARRAY(
          SELECT filtered_tokens.sale_address
          FROM filtered_tokens
          ORDER BY filtered_tokens.rank ${orderDirection}, filtered_tokens.sale_address ASC
          LIMIT ${TokensService.RANK_ORDER_DEPTH}
        ) AS ids`,
      parameters,
    );
    return {
      ids: row?.ids ?? [],
      total: Number(row?.total_items ?? 0),
    };
  }

  private buildTokensOrderClause(
    alias: string,
    orderBy: string,
    orderDirection: 'ASC' | 'DESC',
  ): string {
    // sale_address breaks ties, so paging through equal values (holders,
    // price, the unranked block) never repeats or skips a token.
    if (orderBy === 'trending_score') {
      return `${alias}.trending_score ${orderDirection},
         CASE
           WHEN ${alias}.trending_score = 0
             THEN ${alias}.created_at
           ELSE NULL
         END DESC,
         ${alias}.created_at DESC,
         ${alias}.sale_address ASC`;
    }

    const [orderColumn] = this.tokensOrderColumns(orderBy);

    return `${alias}.${orderColumn} ${orderDirection}, ${alias}.sale_address ASC`;
  }

  // The columns buildTokensOrderClause reads besides sale_address.
  private tokensOrderColumns(orderBy: string): string[] {
    if (orderBy === 'trending_score') {
      return ['trending_score', 'created_at'];
    }
    return [orderBy === 'treasury' ? 'dao_balance' : orderBy];
  }

  applyListEligibilityFilters(
    queryBuilder: SelectQueryBuilder<Token>,
  ): SelectQueryBuilder<Token> {
    queryBuilder.leftJoin(
      TokenEligibilityCounts,
      'eligibility_post_counts',
      'eligibility_post_counts.symbol = UPPER(token.symbol)',
    );

    queryBuilder.leftJoin(
      TokenTradeEligibilityCounts,
      'eligibility_trade_counts',
      'eligibility_trade_counts.sale_address = token.sale_address',
    );

    return queryBuilder.andWhere(
      `(
        token.holders_count >= :eligibilityMinHolders
        AND COALESCE(eligibility_post_counts.post_count, 0) >= :eligibilityMinPosts
        AND COALESCE(eligibility_trade_counts.trade_count, 0) >= :eligibilityMinTrades
      )`,
      {
        eligibilityMinHolders: TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_HOLDERS,
        eligibilityMinPosts:
          TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_TOKEN_POSTS_ALL_TIME,
        eligibilityMinTrades: TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_TRADES_ALL_TIME,
      },
    );
  }

  async getTrendingEligibilityBreakdown(
    address: string,
  ): Promise<TokenTrendingEligibilityBreakdown> {
    const token = await this.findByAddress(address, true);

    if (!token) {
      throw new NotFoundException(`Token with address ${address} not found`);
    }

    const normalizedSymbol = (token.symbol || '').trim().toUpperCase();
    const [counts, tradeCounts] = await Promise.all([
      this.tokenEligibilityCountsRepository.findOne({
        where: { symbol: normalizedSymbol },
      }),
      this.tokenTradeEligibilityCountsRepository.findOne({
        where: { sale_address: token.sale_address },
      }),
    ]);

    const holdersCount = Number(token.holders_count || 0);
    const postCount = Number(counts?.post_count || 0);
    const tradeCount = Number(tradeCounts?.trade_count || 0);

    const passes = {
      holders: holdersCount >= TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_HOLDERS,
      posts:
        postCount >= TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_TOKEN_POSTS_ALL_TIME,
      trades: tradeCount >= TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_TRADES_ALL_TIME,
      eligible: false,
    };
    passes.eligible = passes.holders && passes.posts && passes.trades;

    return {
      sale_address: token.sale_address,
      symbol: token.symbol,
      holders_count: holdersCount,
      post_count: postCount,
      stored_post_count: Number(counts?.stored_post_count || 0),
      content_post_count: Number(counts?.content_post_count || 0),
      trade_count: tradeCount,
      thresholds: {
        min_holders: TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_HOLDERS,
        min_posts: TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_TOKEN_POSTS_ALL_TIME,
        min_trades: TOKEN_LIST_ELIGIBILITY_CONFIG.MIN_TRADES_ALL_TIME,
      },
      passes,
    };
  }

  async getTokensByAex9Address(aex9Addresses: string[]): Promise<Token[]> {
    if (!aex9Addresses.length) {
      return [];
    }
    return this.tokensRepository.find({
      where: { address: In(aex9Addresses) },
    });
  }

  async createTokenFromRawTransaction(rawTransaction: any): Promise<Token> {
    const stored = await this.storeCreateTransaction(rawTransaction);
    if (!stored) {
      return null;
    }
    if (stored.written) {
      // The upsert may have reset the row. Marked first, so the pull reads
      // this mark and clears it only after a clean read.
      await this.markForRefresh(stored.token.sale_address);
    }
    await this.queueTokenInfoPull(stored.token.sale_address, {
      lifo: stored.isNewToken,
    });
    return stored.token;
  }

  async queueTokenInfoPull(
    saleAddress: string,
    { lifo = false, shadowCompare = false } = {},
  ): Promise<void> {
    const data: IPullTokenInfoQueue = {
      saleAddress: saleAddress as Encoded.ContractAddress,
      ...(shadowCompare && { shadowCompare }),
    };
    await this.pullTokenInfoQueue.add(data, {
      jobId: `pullTokenInfo-${saleAddress}`,
      lifo,
      removeOnComplete: true,
      // A kept failed job holds its id, so Bull would drop every later pull of
      // this token, the daily refresh included. Stalled jobs end up failed too.
      removeOnFail: true,
    });
  }

  /**
   * Stores the token a factory create tx names, without queueing its info
   * pull. `written` is false when the row already held what the tx says, so
   * the daily replay can tell new and changed rows from the rest.
   */
  async storeCreateTransaction(
    rawTransaction: any,
  ): Promise<{ token: Token; isNewToken: boolean; written: boolean } | null> {
    const tx = rawTransaction.tx;
    const factory = await this.communityFactoryService.getCurrentFactory();
    if (
      tx.function !== 'create_community' ||
      tx.return_type === 'revert' ||
      tx.return?.value?.length < 2
    ) {
      return null;
    }
    // Anyone can deploy a create_community lookalike, and the same-name
    // delete below would then drop the real token.
    if ((tx.contract_id ?? tx.contractId) !== factory.address) {
      return null;
    }
    if (
      // If it's not supported collection, skip
      !Object.keys(factory.collections).includes(tx.arguments[0].value)
    ) {
      return null;
    }
    const daoAddress = tx?.return?.value[0]?.value;
    const saleAddress = tx?.return?.value[1]?.value;

    const tokenName = tx?.arguments?.[1]?.value;
    // Names are unique per collection only, and "-" is valid in every one: a
    // same-name token elsewhere is another token, not a stale one to replace.
    let tokenExists = await this.findByNameOrSymbol(
      tokenName,
      tx.arguments[0].value,
    );

    if (
      !!tokenExists?.sale_address &&
      tokenExists.sale_address !== saleAddress
    ) {
      // delete token
      await this.tokensRepository.delete(tokenExists.sale_address);
      tokenExists = undefined;
    }

    const tokenData = {
      total_supply: new BigNumber(0),
      holders_count: 0,
      address: null,
      ...(tokenExists || {}),
      dao_address: daoAddress,
      sale_address: saleAddress,
      factory_address: factory.address,
      collection: tx?.arguments?.[0]?.value,
      creator_address:
        tx?.callerId || tx?.caller_id || tokenExists?.creator_address,
      created_at: moment(
        rawTransaction?.microTime ||
          rawTransaction?.micro_time ||
          tokenExists?.created_at,
      ).toDate(),
      name: tokenName,
      symbol: tokenName,
      create_tx_hash: rawTransaction?.hash,
    };

    const existingTokenBySaleAddress = await this.findOne(saleAddress);
    const isNewToken = !existingTokenBySaleAddress;

    // The daily sweep replays every create tx. When the row already holds what
    // the tx says, the upsert would only write back the snapshot read above,
    // over anything a concurrent trade stored since. Without `tokenExists` the
    // upsert resets fields, so that case is never skipped.
    const createDataStored =
      !!tokenExists &&
      !!existingTokenBySaleAddress &&
      TokensService.CREATE_TX_FIELDS.every(
        (field) => existingTokenBySaleAddress[field] === tokenData[field],
      ) &&
      existingTokenBySaleAddress.created_at?.getTime?.() ===
        tokenData.created_at.getTime();

    let token = existingTokenBySaleAddress;
    if (!createDataStored) {
      // Mirror createToken() so concurrent requests converge instead of surfacing
      // duplicate-key errors when they race to create the same row.
      // Do not use skipUpdateIfNoValuesChanged here because Token has json columns
      // and PostgreSQL cannot compare json values with "=" during that optimization.
      await this.tokensRepository.upsert(tokenData, {
        conflictPaths: ['sale_address'],
      });
      token = await this.findOne(saleAddress);
    }
    if (!token) {
      throw new Error(
        `Failed to create or retrieve token for sale address: ${saleAddress}`,
      );
    }

    return { token, isNewToken, written: !createDataStored };
  }

  async pullLatestCreatedTokensByNameOrSymbol(name: string): Promise<Token> {
    const factory = await this.communityFactoryService.getCurrentFactory();

    try {
      const transactions = await this.getLatestFactoryCalls(factory.address);

      for (const transaction of transactions) {
        const tokenName = transaction?.tx?.arguments?.[1]?.value;
        if (tokenName === name) {
          // TODO: need to save the transaction too
          return this.createTokenFromRawTransaction(transaction);
        }
      }
    } catch (error: any) {
      this.logger.error(
        `pullLatestCreatedTokensByNameOrSymbol->error::`,
        error,
        error.stack,
      );
    }

    return null;
  }

  /** The last 100 calls to the factory, newest first. */
  private async getLatestFactoryCalls(factoryAddress: string): Promise<any[]> {
    if (this.factoryCallsLoad?.factory === factoryAddress) {
      return this.factoryCallsLoad.load;
    }
    const page =
      this.factoryCallsPage?.factory === factoryAddress
        ? this.factoryCallsPage
        : null;
    if (
      page &&
      Date.now() - page.checkedAt < TokensService.FACTORY_CALLS_REUSE_MS
    ) {
      return page.transactions;
    }

    const fetchCalls = async (limit: number) => {
      const queryString = new URLSearchParams({
        direction: 'backward',
        limit: String(limit),
        type: 'contract_call',
        contract: factoryAddress,
      }).toString();
      const result = await fetchJson(
        `${ACTIVE_NETWORK.middlewareUrl}/v3/transactions?${queryString}`,
      );
      if (!Array.isArray(result?.data)) {
        throw new Error(`unexpected factory calls response for limit ${limit}`);
      }
      return result.data;
    };

    const load = (async () => {
      const startedAt = Date.now();
      if (page) {
        const [newest] = await fetchCalls(1);
        if (newest?.hash === page.newestHash) {
          page.checkedAt = startedAt;
          return page.transactions;
        }
      }
      const transactions = await fetchCalls(100);
      this.factoryCallsPage = {
        factory: factoryAddress,
        newestHash: transactions[0]?.hash,
        transactions,
        checkedAt: startedAt,
      };
      return transactions;
    })();
    const entry = { factory: factoryAddress, load };
    this.factoryCallsLoad = entry;
    try {
      return await load;
    } finally {
      if (this.factoryCallsLoad === entry) {
        this.factoryCallsLoad = null;
      }
    }
  }

  /**
   * Whether a row with a balance is stored for the token, whatever
   * holders_count says. Sells leave rows at 0, which nothing lists.
   */
  async hasStoredHolders(token: Token): Promise<boolean> {
    if (!token.address) {
      return false;
    }
    return this.tokenHoldersRepository.existsBy({
      aex9_address: token.address,
      balance: MoreThan(0),
    });
  }

  // `retry` means a trade landed during the read, so the skipped write still
  // owes the holder list a sync. `null` is any other skip.
  async loadAndSaveTokenHoldersFromMdw(
    saleAddress: Encoded.ContractAddress,
    projection?: TokenHoldersProjection,
  ): Promise<'written' | 'retry' | null> {
    const token = await this.getToken(saleAddress, true);
    if (!token) {
      this.logger.warn(
        `SyncTokenHoldersQueue: token not found for ${saleAddress}, skipping holders sync`,
      );
      return null;
    }

    const aex9Address =
      token?.address || (await this.getTokenAex9Address(token));
    if (!aex9Address) {
      this.logger.warn(
        `SyncTokenHoldersQueue: aex9 address unavailable for ${saleAddress}, skipping holders sync`,
      );
      return null;
    }

    const snapshotToken = await this.tokensRepository.findOne({
      select: { holder_trade_version: true, total_supply: true },
      where: { sale_address: token.sale_address, address: aex9Address },
    });
    if (!snapshotToken) {
      return null;
    }

    const {
      holders: totalHolders,
      truncated,
      contractRead,
    } = await this._loadHoldersData(token, aex9Address);

    if (truncated) {
      this.logger.warn(
        `SyncTokenHoldersQueue: skipping save for ${aex9Address} (partial data, max pages reached); holders_count unchanged`,
      );
      return null;
    }

    // Sorted so both the upsert chunks and their row locks are acquired in a
    // stable order. The source order is balance-ranked and shifts between
    // reads, which is what lets two overlapping syncs of one token cycle.
    const uniqueHolders = Array.from(
      new Map(totalHolders.map((holder) => [holder.id, holder])).values(),
    ).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    // Deleting every row needs three sources to agree: the contract read, mdw
    // (the set is only empty when mdw was too) and the stored supply. A failed
    // read stores a supply of 0, and a lagging node can read a token empty.
    if (!uniqueHolders.length) {
      const supply = new BigNumber(snapshotToken.total_supply);
      const doubt = !contractRead
        ? 'the contract could not be read'
        : !supply.isZero()
          ? `its supply is ${supply.toFixed()}`
          : null;
      if (doubt) {
        // Debug, because it repeats: FixHoldersService re-syncs a token with
        // supply every 5 min, and each pull re-syncs one with stored holders.
        this.logger.debug(
          `SyncTokenHoldersQueue: no holders found for ${aex9Address} but ${doubt}, keeping the stored holders`,
        );
        return null;
      }
    }

    const context = {
      saleAddress,
      aex9Address,
      holderCount: uniqueHolders.length,
    };
    const holderIds = uniqueHolders.map((holder) => holder.id);

    // Upsert-then-prune in one transaction, rather than deleting every row
    // for the token and re-inserting it. The old shape rewrote the whole
    // holder set on every sync even when nothing had changed (4.9M inserts
    // against 4.9M deletes on mainnet), and because the two statements were
    // not atomic, readers between them saw the token with zero holders.
    // Upserting first also means the set is never smaller than it should be.
    const outcome = await this.tokenHoldersRepository.manager.transaction(
      async (manager): Promise<'written' | 'locked' | 'retry'> => {
        // Non-blocking by design. Overlapping syncs of one token take holder
        // row locks in an order that shifts between reads, so their writes can
        // cycle; the try- variant never waits, so it can neither tie up a pool
        // connection nor become an edge in a lock cycle. The xact scope
        // releases it on commit and on rollback alike, and being server-side
        // it also covers the window where the queue's Redis lock has expired
        // or been released early while this sync is still running.
        const [lock] = await manager.query(
          'SELECT pg_try_advisory_xact_lock($1::int4, hashtext($2)) AS locked',
          [TokensService.HOLDER_SYNC_LOCK_NS, aex9Address],
        );
        if (!lock?.locked) {
          return 'locked';
        }

        // Trades lock the token before changing holder rows. Check the version
        // under that same lock to detect trades committed during the chain read.
        const tokenRepository = manager.getRepository(Token);
        const current = await tokenRepository.findOne({
          select: { holder_trade_version: true },
          where: {
            ...projection?.expectedToken,
            sale_address: token.sale_address,
            address: aex9Address,
          },
          lock: { mode: 'for_no_key_update', onLocked: 'skip_locked' },
        });
        if (
          !current ||
          current.holder_trade_version !== snapshotToken.holder_trade_version
        ) {
          return 'retry';
        }

        for (
          let start = 0;
          start < uniqueHolders.length;
          start += this.holderUpsertChunkRows
        ) {
          const chunk = uniqueHolders.slice(
            start,
            start + this.holderUpsertChunkRows,
          );
          await runWithDatabaseIssueLogging({
            logger: this.logger,
            stage: 'token holders upsert',
            context,
            operation: () =>
              manager.getRepository(TokenHolder).upsert(chunk, {
                conflictPaths: ['id'],
                skipUpdateIfNoValuesChanged: true,
              }),
          });
        }
        await runWithDatabaseIssueLogging({
          logger: this.logger,
          stage: 'token holders prune',
          context,
          // `<> ALL($2::text[])` rather than `NOT IN (:...ids)`: a popular
          // token's holder set would otherwise become thousands of bind params.
          // An empty set removes every row, as it must once no holder is left.
          operation: () =>
            manager.query(
              `DELETE FROM token_holder WHERE aex9_address = $1 AND id <> ALL($2::text[])`,
              [aex9Address, holderIds],
            ),
        });

        await runWithDatabaseIssueLogging({
          logger: this.logger,
          stage: 'token holders count update',
          context,
          operation: () =>
            tokenRepository.update(
              {
                sale_address: token.sale_address,
                holders_count: Raw(
                  (column) => `${column} IS DISTINCT FROM :holdersCount`,
                  { holdersCount: uniqueHolders.length },
                ),
              },
              { holders_count: uniqueHolders.length },
            ),
        });
        await projection?.write(manager, aex9Address);
        return 'written';
      },
    );

    if (outcome === 'locked') {
      this.logger.debug(
        `SyncTokenHoldersQueue: another sync holds the write lock for ${aex9Address}, skipping holder write`,
      );
      return null;
    }
    if (outcome === 'retry') {
      this.logger.debug(
        `SyncTokenHoldersQueue: token ${aex9Address} changed during the read, skipping holder write`,
      );
      return 'retry';
    }

    return 'written';
  }

  async _loadHoldersData(
    token: Token,
    aex9Address: string,
  ): Promise<{
    holders: Array<{
      id: string;
      aex9_address: string;
      address: string;
      balance: BigNumber;
    }>;
    truncated: boolean;
    // Whether balances() was read, even when it found no holders.
    contractRead: boolean;
  }> {
    const contractHolders = await this._loadHoldersFromContract(
      token,
      aex9Address,
    );
    if (contractHolders?.length) {
      return { holders: contractHolders, truncated: false, contractRead: true };
    }
    this.logger.warn(
      `SyncTokenHoldersQueue: falling back to middleware balances for ${aex9Address}`,
    );
    const mdwHolders = await this.loadData(
      token,
      aex9Address,
      `${ACTIVE_NETWORK.middlewareUrl}/v3/aex9/${aex9Address}/balances?by=amount&limit=100`,
    );
    // Not `!== null`: without strictNullChecks a stray `return;` would compile
    // and count as a read, which can let the sync delete every row.
    return { ...mdwHolders, contractRead: Array.isArray(contractHolders) };
  }

  async loadData(
    token: Token,
    aex9Address: string,
    url: string,
  ): Promise<{
    holders: Array<{
      id: string;
      aex9_address: string;
      address: string;
      balance: BigNumber;
    }>;
    truncated: boolean;
  }> {
    const totalHolders: Array<{
      id: string;
      aex9_address: string;
      address: string;
      balance: BigNumber;
    }> = [];
    let nextUrl: string | null = url;
    let page = 1;

    while (nextUrl) {
      try {
        if (page > this.maxHoldersPages) {
          this.logger.error(
            `SyncTokenHoldersQueue:max pages reached for ${aex9Address} (${this.maxHoldersPages})`,
          );
          return { holders: totalHolders, truncated: true };
        }

        const response = await fetchJson(nextUrl);
        if (!response.data) {
          this.logger.error(
            `SyncTokenHoldersQueue:failed to load data from url::${nextUrl}`,
          );
          this.logger.error(`SyncTokenHoldersQueue:response::`, response);
          return { holders: totalHolders, truncated: true };
        }

        const holders = response.data.filter((item) => item.amount > 0);
        this.logger.debug(
          `SyncTokenHoldersQueue->holders:${holders.length}`,
          nextUrl,
        );

        for (const holder of holders) {
          totalHolders.push({
            id: `${holder.account_id}_${aex9Address}`,
            aex9_address: aex9Address,
            address: holder.account_id,
            balance: new BigNumber(holder.amount || 0),
          });
        }

        nextUrl = resolveMiddlewareNextUrl(
          response.next,
          ACTIVE_NETWORK.middlewareUrl,
        );
        page++;
      } catch (error: any) {
        this.logger.error(`SyncTokenHoldersQueue->error`, error, error.stack);
        return {
          holders: totalHolders,
          truncated: true,
        };
      }
    }

    return { holders: totalHolders, truncated: false };
  }

  // null when balances() could not be read, so an empty array always means a
  // read that found no holders.
  async _loadHoldersFromContract(token: Token, aex9Address: string) {
    const contractNotReadyMaxAttempts = this.contractNotPresentMaxAttempts;
    const totalRetryAttempts = Math.max(
      contractNotReadyMaxAttempts,
      this.holderLoadRetryMaxAttempts,
    );

    for (let attempt = 1; attempt <= totalRetryAttempts; attempt++) {
      try {
        const contracts = await this.getTokenContractsBySaleAddress(
          token.sale_address as Encoded.ContractAddress,
        );
        const tokenContractInstance = contracts?.tokenContractInstance;

        if (!tokenContractInstance) {
          this.logger.warn(
            `SyncTokenHoldersQueue->_loadHoldersFromContract: contract instance unavailable for ${aex9Address}, switching to middleware`,
          );
          return null;
        }

        const holderBalances = await this.withTimeout(
          tokenContractInstance.balances(),
          this.contractCallTimeoutMs,
          `balances() timeout for ${aex9Address}`,
        );
        const holders = Array.from(holderBalances.decodedResult)
          .map(([key, value]: any) => ({
            id: `${key}_${aex9Address}`,
            aex9_address: aex9Address,
            address: key,
            balance: new BigNumber(value),
          }))
          .filter((item) => item.balance.gt(0))
          .sort((a, b) => b.balance.minus(a.balance).toNumber());

        return holders;
      } catch (error: any) {
        const isOutOfGasError = this.isOutOfGasError(error);
        const isContractNotReadyError = this.isContractNotReadyError(error);
        const isTimeoutError = error?.message?.includes('timeout');

        if (isOutOfGasError) {
          this.logger.warn(
            `SyncTokenHoldersQueue->_loadHoldersFromContract: out of gas for ${aex9Address}, switching to middleware`,
          );
          return null;
        }

        if (isContractNotReadyError) {
          if (attempt < contractNotReadyMaxAttempts) {
            const waitMs = this.contractNotPresentRetryDelayMs * attempt;
            this.logger.warn(
              `SyncTokenHoldersQueue->_loadHoldersFromContract: contract not ready for ${aex9Address} (attempt ${attempt}/${contractNotReadyMaxAttempts}), retrying in ${waitMs}ms`,
            );
            await this.sleep(waitMs);
            continue;
          }

          throw new RetryableTokenHoldersSyncError(
            `SyncTokenHoldersQueue->_loadHoldersFromContract: contract not ready for ${aex9Address}, retrying in ${this.contractNotPresentRetryDelayMs}ms`,
            this.contractNotPresentRetryDelayMs,
          );
        }

        // A timed-out dry-run keeps running on the node, so retrying it only
        // stacks more work on a node that is already slow.
        if (!isTimeoutError && attempt < this.holderLoadRetryMaxAttempts) {
          const waitMs = 500 * attempt;
          this.logger.warn(
            `SyncTokenHoldersQueue->_loadHoldersFromContract: attempt ${attempt}/${this.holderLoadRetryMaxAttempts} failed for ${aex9Address}, retrying in ${waitMs}ms`,
          );
          await this.sleep(waitMs);
          continue;
        }

        this.logger.error(
          `SyncTokenHoldersQueue->_loadHoldersFromContract:failed to load holders from contract`,
          error,
          error.stack,
        );
        return null;
      }
    }

    return null;
  }

  private isContractNotReadyError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes('contract_does_not_exist');
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    errorMessage: string,
  ): Promise<T> {
    let timeoutHandle: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<T>((_, reject) => {
      timeoutHandle = setTimeout(
        () => reject(new Error(errorMessage)),
        timeoutMs,
      );
    });

    try {
      return await Promise.race([promise, timeoutPromise]);
    } finally {
      clearTimeout(timeoutHandle!);
    }
  }

  private isOutOfGasError(error: any): boolean {
    const message = error?.message?.toLowerCase?.() || '';
    return (
      message.includes('out of gas') || error?.name === 'NodeInvocationError'
    );
  }

  private isContractNotPresentError(error: any): boolean {
    const message =
      `${error?.message || ''} ${error?.reason || ''}`.toLowerCase();
    return (
      message.includes('contract not found') || message.includes('not_present')
    );
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private normalizeCappedValue(raw: number, cap: number): number {
    if (!Number.isFinite(raw) || raw <= 0 || cap <= 0) {
      return 0;
    }

    return Math.log1p(Math.min(raw, cap)) / Math.log1p(cap);
  }

  private buildTrendingMetric(raw: number, cap: number): TrendingSignalMetric {
    return {
      raw,
      cap,
      normalized: this.normalizeCappedValue(raw, cap),
    };
  }

  private getLatestDate(
    ...dates: Array<Date | string | null | undefined>
  ): Date | null {
    const validDates = dates
      .filter(Boolean)
      .map((value) => new Date(value as Date | string))
      .filter((value) => !Number.isNaN(value.getTime()))
      .sort((a, b) => b.getTime() - a.getTime());

    return validDates[0] ?? null;
  }

  /**
   * Enqueues a trending-score recompute per symbol instead of running it
   * inline. Saving a post synchronously ran a RECURSIVE thread CTE + tips +
   * reads aggregation (`calculateTokenTrendingMetrics`) per mentioned symbol
   * on the request path; each job here is deduped by symbol (`jobId`) with a
   * short delay so a burst of posts mentioning the same symbol collapses
   * into one recompute instead of one per post.
   */
  async queueTrendingScoresForSymbols(symbols: string[]): Promise<void> {
    const normalizedSymbols = [
      ...new Set(
        symbols
          .map((symbol) => (symbol || '').trim().toUpperCase())
          .filter(Boolean),
      ),
    ];

    await Promise.all(
      normalizedSymbols.map((symbol) =>
        this.updateTrendingScoresQueue.add(
          { symbol },
          {
            jobId: `updateTrendingScores-${symbol}`,
            delay: 5_000,
            removeOnComplete: true,
            removeOnFail: true,
            // Bull defaults `attempts` to 1 -- without this, a transient DB
            // blip during calculateTokenTrendingMetrics fails the job once
            // and it's gone, silently leaving that symbol's trending score
            // stale until another post happens to mention it again.
            attempts: 3,
            backoff: { type: 'exponential', delay: 5_000 },
          },
        ),
      ),
    );
  }

  async updateTrendingScoresForSymbols(symbols: string[]): Promise<void> {
    const normalizedSymbols = [
      ...new Set(
        symbols
          .map((symbol) => (symbol || '').trim().toUpperCase())
          .filter(Boolean),
      ),
    ];

    if (!normalizedSymbols.length) {
      return;
    }

    const tokens = await this.tokensRepository
      .createQueryBuilder('token')
      .where('token.unlisted = false')
      .andWhere('UPPER(token.symbol) IN (:...symbols)', {
        symbols: normalizedSymbols,
      })
      .getMany();

    if (!tokens.length) {
      return;
    }

    await this.updateMultipleTokensTrendingScores(tokens);
  }

  /**
   * Calculate 24-hour trending metrics for a token
   */
  async calculateTokenTrendingMetrics(token: Token): Promise<TrendingMetrics> {
    const windowStart = moment()
      .subtract(TRENDING_SCORE_CONFIG.WINDOW_HOURS, 'hours')
      .toDate();
    // Reads are stored per UTC day.
    const windowStartDate = moment.utc(windowStart).format('YYYY-MM-DD');
    const normalizedSymbol = (token.symbol || '').trim().toUpperCase();

    const [tradeRows, socialRows] = await Promise.all([
      this.transactionsRepository.query(
        `
          SELECT
            COUNT(DISTINCT t.address) AS active_wallets,
            COUNT(*) FILTER (WHERE t.tx_type = 'buy') AS buy_count,
            COUNT(*) FILTER (WHERE t.tx_type = 'sell') AS sell_count,
            COALESCE(
              SUM(
                CASE
                  WHEN t.tx_type IN ('buy', 'sell', 'create_community')
                    THEN NULLIF(t.amount_ae, 'NaN')
                  ELSE 0
                END
              ),
              0
            ) AS volume_ae,
            MAX(t.created_at) AS last_trade_at
          FROM transactions t
          WHERE t.sale_address = $1
            AND t.created_at >= $2
        `,
        [token.sale_address, windowStart],
      ),
      this.postsRepository.query(
        `
          WITH RECURSIVE mentioned_root_posts AS (
            SELECT post.id, post.post_id, post.sender_address, post.created_at
            FROM posts post
            WHERE post.is_hidden = false
              AND post.created_at >= $1
              AND post.post_id IS NULL
              AND ${buildTokenMentionExistsSql('post', '$2')}
          ),
          directly_mentioned_comments AS (
            SELECT post.id, post.post_id, post.sender_address, post.created_at
            FROM posts post
            WHERE post.is_hidden = false
              AND post.created_at >= $1
              AND post.post_id IS NOT NULL
              AND ${buildTokenMentionExistsSql('post', '$2')}
          ),
          seed_posts AS (
            SELECT * FROM mentioned_root_posts
            UNION
            SELECT * FROM directly_mentioned_comments
          ),
          thread_comments AS (
            SELECT comment.id, comment.post_id, comment.sender_address, comment.created_at
            FROM posts comment
            INNER JOIN seed_posts seed ON comment.post_id = seed.id
            WHERE comment.is_hidden = false
              AND comment.created_at >= $1
            UNION
            SELECT child.id, child.post_id, child.sender_address, child.created_at
            FROM posts child
            INNER JOIN thread_comments thread ON child.post_id = thread.id
            WHERE child.is_hidden = false
              AND child.created_at >= $1
          ),
          matched_posts AS (
            SELECT * FROM seed_posts
            UNION
            SELECT * FROM thread_comments
          ),
          matched_post_ids AS (
            SELECT DISTINCT id FROM matched_posts
          ),
          social_activity AS (
            SELECT created_at FROM matched_posts
            UNION ALL
            SELECT tip.created_at
            FROM tips tip
            INNER JOIN posts tipped_post ON tipped_post.id = tip.post_id
            WHERE tip.post_id IN (SELECT id FROM matched_post_ids)
              AND tip.sender_address != tipped_post.sender_address
              AND tip.created_at >= $1
          )
          SELECT
            (SELECT COUNT(*) FROM mentioned_root_posts) AS mention_posts,
            (SELECT COUNT(*) FROM matched_posts WHERE post_id IS NOT NULL) AS mention_comments,
            (SELECT COUNT(DISTINCT sender_address) FROM matched_posts) AS unique_authors,
            (
              SELECT COUNT(*)
              FROM tips tip
              INNER JOIN posts tipped_post ON tipped_post.id = tip.post_id
              WHERE tip.post_id IN (SELECT id FROM matched_post_ids)
                AND tip.sender_address != tipped_post.sender_address
                AND tip.created_at >= $1
            ) AS tips_count,
            (
              SELECT COALESCE(SUM(CAST(NULLIF(tip.amount, '') AS DECIMAL)), 0)
              FROM tips tip
              INNER JOIN posts tipped_post ON tipped_post.id = tip.post_id
              WHERE tip.post_id IN (SELECT id FROM matched_post_ids)
                AND tip.sender_address != tipped_post.sender_address
                AND tip.created_at >= $1
            ) AS tips_amount_ae,
            (
              SELECT COALESCE(SUM(reads.reads), 0)
              FROM post_reads_daily reads
              WHERE reads.post_id IN (SELECT id FROM matched_post_ids)
                AND reads.date >= $3::date
            ) AS reads,
            -- As text: a timestamp would be read as local midnight, not UTC.
            (
              SELECT MAX(reads.date)::text
              FROM post_reads_daily reads
              WHERE reads.post_id IN (SELECT id FROM matched_post_ids)
                AND reads.date >= $3::date
            ) AS last_read_day,
            (SELECT MAX(created_at) FROM social_activity) AS last_social_activity_at
        `,
        [windowStart, normalizedSymbol, windowStartDate],
      ),
    ]);

    const trade = tradeRows[0] ?? {};
    const social = socialRows[0] ?? {};

    const tradingSignals = {
      active_wallets: this.buildTrendingMetric(
        Number(trade.active_wallets || 0),
        TRENDING_SCORE_CONFIG.CAPS.activeWallets,
      ),
      buy_count: this.buildTrendingMetric(
        Number(trade.buy_count || 0),
        TRENDING_SCORE_CONFIG.CAPS.buyCount,
      ),
      sell_count: this.buildTrendingMetric(
        Number(trade.sell_count || 0),
        TRENDING_SCORE_CONFIG.CAPS.sellCount,
      ),
      volume_ae: this.buildTrendingMetric(
        Number(trade.volume_ae || 0),
        TRENDING_SCORE_CONFIG.CAPS.volumeAe,
      ),
    };

    const socialSignals = {
      mention_posts: this.buildTrendingMetric(
        Number(social.mention_posts || 0),
        TRENDING_SCORE_CONFIG.CAPS.mentionPosts,
      ),
      mention_comments: this.buildTrendingMetric(
        Number(social.mention_comments || 0),
        TRENDING_SCORE_CONFIG.CAPS.mentionComments,
      ),
      unique_authors: this.buildTrendingMetric(
        Number(social.unique_authors || 0),
        TRENDING_SCORE_CONFIG.CAPS.uniqueAuthors,
      ),
      tips_count: this.buildTrendingMetric(
        Number(social.tips_count || 0),
        TRENDING_SCORE_CONFIG.CAPS.tipsCount,
      ),
      tips_amount_ae: this.buildTrendingMetric(
        Number(social.tips_amount_ae || 0),
        TRENDING_SCORE_CONFIG.CAPS.tipsAmountAe,
      ),
      reads: this.buildTrendingMetric(
        Number(social.reads || 0),
        TRENDING_SCORE_CONFIG.CAPS.reads,
      ),
    };

    const tradingScore =
      TRENDING_SCORE_CONFIG.TRADING_WEIGHTS.activeWallets *
        tradingSignals.active_wallets.normalized +
      TRENDING_SCORE_CONFIG.TRADING_WEIGHTS.buyCount *
        tradingSignals.buy_count.normalized +
      TRENDING_SCORE_CONFIG.TRADING_WEIGHTS.sellCount *
        tradingSignals.sell_count.normalized +
      TRENDING_SCORE_CONFIG.TRADING_WEIGHTS.volumeAe *
        tradingSignals.volume_ae.normalized;

    const socialScore =
      TRENDING_SCORE_CONFIG.SOCIAL_WEIGHTS.mentionPosts *
        socialSignals.mention_posts.normalized +
      TRENDING_SCORE_CONFIG.SOCIAL_WEIGHTS.mentionComments *
        socialSignals.mention_comments.normalized +
      TRENDING_SCORE_CONFIG.SOCIAL_WEIGHTS.uniqueAuthors *
        socialSignals.unique_authors.normalized +
      TRENDING_SCORE_CONFIG.SOCIAL_WEIGHTS.tipsCount *
        socialSignals.tips_count.normalized +
      TRENDING_SCORE_CONFIG.SOCIAL_WEIGHTS.tipsAmountAe *
        socialSignals.tips_amount_ae.normalized +
      TRENDING_SCORE_CONFIG.SOCIAL_WEIGHTS.reads *
        socialSignals.reads.normalized;

    const preDecayScore =
      TRENDING_SCORE_CONFIG.GROUP_WEIGHTS.trading * tradingScore +
      TRENDING_SCORE_CONFIG.GROUP_WEIGHTS.social * socialScore;

    const lastTradeAt = trade.last_trade_at
      ? new Date(trade.last_trade_at)
      : null;
    const lastSocialActivityAt = this.getLatestDate(
      social.last_social_activity_at,
      social.last_read_day,
    );
    const lastActivityAt = this.getLatestDate(
      lastTradeAt,
      lastSocialActivityAt,
    );
    const ageHoursSinceLastActivity = lastActivityAt
      ? Math.max(0, (Date.now() - lastActivityAt.getTime()) / (1000 * 60 * 60))
      : TRENDING_SCORE_CONFIG.WINDOW_HOURS;

    const decayMultiplier =
      preDecayScore > 0
        ? 1 /
          Math.pow(
            1 +
              ageHoursSinceLastActivity / TRENDING_SCORE_CONFIG.DECAY.biasHours,
            TRENDING_SCORE_CONFIG.DECAY.gravity,
          )
        : 0;

    const finalScore = Number((preDecayScore * decayMultiplier).toFixed(6));

    return {
      window_hours: TRENDING_SCORE_CONFIG.WINDOW_HOURS,
      last_activity_at: lastActivityAt,
      last_trade_at: lastTradeAt,
      last_social_activity_at: lastSocialActivityAt,
      age_hours_since_last_activity: Number(
        ageHoursSinceLastActivity.toFixed(4),
      ),
      decay_multiplier: Number(decayMultiplier.toFixed(6)),
      trading_signals: tradingSignals,
      social_signals: socialSignals,
      component_scores: {
        trading: Number(tradingScore.toFixed(6)),
        social: Number(socialScore.toFixed(6)),
        pre_decay: Number(preDecayScore.toFixed(6)),
      },
      trending_score: {
        formula:
          '((trading_weight * trading_score) + (social_weight * social_score)) * freshness_decay',
        result: finalScore,
        pre_decay: Number(preDecayScore.toFixed(6)),
      },
    };
  }

  /**
   * Calculate and update trending score for a single token
   */
  async updateTokenTrendingScore(token: Token): Promise<{
    metrics: TrendingMetrics;
    token: Token;
  }> {
    if (!token) {
      throw new NotFoundException('Token not found');
    }

    try {
      const metrics = await this.calculateTokenTrendingMetrics(token);
      const safeScore = Number.isFinite(metrics.trending_score.result)
        ? metrics.trending_score.result
        : 0;

      // Update the token's trending score in the database
      await this.tokensRepository.update(token.sale_address, {
        trending_score: safeScore,
        trending_score_update_at: new Date(),
      });

      return {
        metrics,
        token: {
          ...token,
          trending_score: safeScore,
          trending_score_update_at: new Date(),
        },
      };
    } catch (error) {
      this.logger.error(
        `Failed to update trending score for token ${token.sale_address}`,
        error,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  /**
   * Calculate and update trending scores for multiple tokens
   */
  async updateMultipleTokensTrendingScores(tokens: Token[]): Promise<void> {
    if (!tokens.length) {
      return;
    }

    const concurrency = Math.max(
      1,
      TRENDING_SCORE_CONFIG.MAX_CONCURRENT_UPDATES,
    );

    for (let index = 0; index < tokens.length; index += concurrency) {
      const batch = tokens.slice(index, index + concurrency);
      await Promise.allSettled(
        batch.map((token) => this.updateTokenTrendingScore(token)),
      );
    }
  }
}
