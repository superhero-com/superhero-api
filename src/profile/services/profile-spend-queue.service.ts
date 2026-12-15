import { encode, Encoding, MemoryAccount } from '@aeternity/aepp-sdk';
import {
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { parseProfilePrivateKeyBytes } from './profile-private-key.util';

export class SponsorAccountBusyError extends ServiceUnavailableException {
  constructor() {
    super('Sponsor account has a transaction in progress; retry shortly');
  }
}

/** Shared wallet queue, with a database lock across API replicas and restart guards. */
@Injectable()
export class ProfileSpendQueueService {
  private readonly queuesByKey = new Map<string, Promise<void>>();
  private readonly accountsByKey = new Map<string, MemoryAccount>();
  private readonly accountInitErrorsByKey = new Map<string, Error>();

  constructor(
    @Optional() @Inject(DataSource) private readonly dataSource?: DataSource,
  ) {}

  get coordinated() {
    return (
      this.dataSource?.isInitialized === true &&
      this.dataSource.options.type === 'postgres'
    );
  }

  async enqueueSpend(
    privateKey: string,
    work: () => Promise<void>,
    options: { purpose?: 'shorts-like' } = {},
  ): Promise<void> {
    // Serialize by the NORMALIZED key, not the raw string: two env values that
    // encode the same wallet differently (e.g. a 32-byte seed vs the 64-byte
    // secret key, or differing case/prefix) must share ONE queue. Two queues for
    // the same on-chain account would let concurrent spends collide on the
    // account nonce and strand a payout.
    const queueKey = this.queueKeyFor(privateKey);
    const currentQueue = this.queuesByKey.get(queueKey) || Promise.resolve();
    const coordinatedWork = () =>
      this.withWalletLock(privateKey, work, options.purpose);
    const current = currentQueue.then(coordinatedWork, coordinatedWork);
    this.queuesByKey.set(
      queueKey,
      current.then(
        () => undefined,
        () => undefined,
      ),
    );
    return current;
  }

  private async withWalletLock(
    privateKey: string,
    work: () => Promise<void>,
    purpose?: 'shorts-like',
  ) {
    // Direct unit-test construction and legacy standalone callers retain the local queue.
    // The hosted Shorts worker explicitly requires a connected database coordinator.
    if (!this.dataSource) return work();
    if (!this.coordinated) throw new SponsorAccountBusyError();
    const account = this.getRewardAccount(
      privateKey,
      'PROFILE_CHAIN_NAME_PRIVATE_KEY',
    );
    const key = `superhero-wallet-spend:${account.address}`;
    const runner = this.dataSource.createQueryRunner();
    let locked = false;
    try {
      await runner.connect();
      const [lock] = await runner.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',
        [key],
      );
      locked = lock.locked === true;
      if (!locked) throw new SponsorAccountBusyError();
      if (purpose !== 'shorts-like') {
        const [schema] = await runner.query(
          "SELECT to_regclass('shorts_like_sponsorship_jobs') IS NOT NULL AS present",
        );
        if (schema.present) {
          const [state] = await runner.query(
            `SELECT EXISTS(
            SELECT FROM shorts_like_sponsor_accounts WHERE payer=$1 AND quarantined
            UNION ALL SELECT FROM shorts_like_sponsorship_jobs WHERE payer=$1 AND status IN ('claimed','signed','recovering')
          ) AS pending`,
            [account.address],
          );
          // A persisted Like keeps its nonce across process restarts, including lost broadcasts.
          // The Like worker can enter this lock to settle or expire that exact transaction.
          if (state.pending) throw new SponsorAccountBusyError();
        }
      }
      await work();
    } finally {
      try {
        if (locked)
          await runner.query(
            'SELECT pg_advisory_unlock(hashtextextended($1,0))',
            [key],
          );
      } catch {
        // Never return a potentially locked session to the application pool.
        (runner as any).databaseConnection?.connection?.stream?.destroy();
      } finally {
        await runner.release();
      }
    }
  }

  /**
   * Stable per-account queue key. Falls back to the raw key only when it cannot
   * be normalized (a malformed key surfaces its real error later in `work` via
   * getRewardAccount).
   */
  private queueKeyFor(privateKey: string): string {
    try {
      return this.normalizePrivateKey(privateKey, 'PROFILE_REWARD_PRIVATE_KEY');
    } catch {
      return privateKey;
    }
  }

  getRewardAccount(
    privateKey: string,
    privateKeyEnvName: string,
  ): MemoryAccount {
    // Cache by the SAME normalized key the queue serializes on, so two env
    // encodings of one wallet resolve to a single cached account (and a single
    // cached init error) rather than splitting into two.
    const cacheKey = this.queueKeyFor(privateKey);
    const cached = this.accountsByKey.get(cacheKey);
    if (cached) {
      return cached;
    }
    const existingError = this.accountInitErrorsByKey.get(cacheKey);
    if (existingError) {
      throw existingError;
    }

    try {
      const normalized = this.normalizePrivateKey(
        privateKey,
        privateKeyEnvName,
      );
      const account = new MemoryAccount(normalized);
      this.accountsByKey.set(cacheKey, account);
      return account;
    } catch (error) {
      const normalizedError =
        error instanceof Error ? error : new Error(String(error));
      this.accountInitErrorsByKey.set(cacheKey, normalizedError);
      throw normalizedError;
    }
  }

  private normalizePrivateKey(
    privateKey: string,
    privateKeyEnvName: string,
  ): `sk_${string}` {
    try {
      const keyBytes = parseProfilePrivateKeyBytes(privateKey);
      const seed = keyBytes.length === 64 ? keyBytes.subarray(0, 32) : keyBytes;
      return encode(seed, Encoding.AccountSecretKey) as `sk_${string}`;
    } catch {
      throw new Error(
        `${privateKeyEnvName} must be a 32-byte seed or 64-byte secret key`,
      );
    }
  }
}
