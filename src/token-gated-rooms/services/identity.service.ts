import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { ConfigType } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Account } from '@/account/entities/account.entity';
import {
  RoomMembership,
  RoomMembershipRelayState,
  RoomMembershipRole,
} from '../entities/room-membership.entity';
import { RoomRetiredPubkey } from '../entities/room-retired-pubkey.entity';
import {
  TGR_LINK_CHANGED,
  TGR_PUBKEY_RETIRED,
  TgrLinkChangedPayload,
  TgrPubkeyRetiredPayload,
} from '../events';
import tgrConfig from '../config/tgr.config';
import { normalizePubkey } from '../nostr/pubkey';

/** Which `room_membership` rows {@link IdentityService.setMemberPubkey} writes. */
export type MembershipPubkeyTarget =
  { member_address: string } | { id: number };

/** Columns {@link IdentityService.setMemberPubkey} may write in the same statement. */
export interface MembershipRowValues {
  eligible?: boolean;
  role?: RoomMembershipRole;
  relay_state?: RoomMembershipRelayState;
}

/** A key a row stopped using, as recorded in `room_retired_pubkey`. */
export interface RetiredMemberPubkey {
  saleAddress: string;
  memberAddress: string;
  pubkey: string;
  /** The row's `relay_state` before this write. */
  relayState: RoomMembershipRelayState;
}

const ROW_VALUE_COLUMNS = ['eligible', 'role', 'relay_state'] as const;

function quotedTable(metadata: { schema?: string; tableName: string }): string {
  return [metadata.schema, metadata.tableName]
    .filter(Boolean)
    .map((part) => `"${part}"`)
    .join('.');
}

/**
 * AE-address ↔ nostr-pubkey resolution for token-gated rooms (Task 05).
 *
 * The single source of the mapping the eligibility (Task 06) and membership-sync
 * (Task 10) pipelines need. It reads the **already-materialized**
 * `Account.links[<provider>]` value (populated reactively + verbatim by
 * `AddressLinksPluginSyncService` — we do NOT re-scan the chain), normalizes it
 * strictly to lowercase 64-hex (`npub`→hex via {@link normalizePubkey}), and
 * keeps an in-memory `address↔pubkey` cache for the hot path.
 *
 * ## Unlinked-but-eligible invariant (plan §6.6 — VERIFIED)
 * Private-room access requires **BOTH** an on-chain balance **AND** a nostr link.
 * An eligible holder with no parseable nostr link MUST be recorded as
 * `eligible=true, member_pubkey=null, relay_state='pending_add'` and is **NEVER
 * published** (no `9000`) and **NEVER removed** (no `9001`). This service owns
 * *writing* the null-pubkey/`pending_add` state; it never advances such a row.
 * Eligibility itself is decided by Task 06; publish/skip by Task 10.
 *
 * ## Validation discipline
 * A `member_pubkey` is only ever written when it passes `HEX64`. If
 * `Account.links[<provider>]` exists but is unparseable, the holder is treated as
 * **unlinked** (member_pubkey nulled) — we never persist a malformed pubkey.
 *
 * Registered `mode: 'shared'`, `export: true` so Tasks 06/10 can inject it.
 */
@Injectable()
export class IdentityService {
  private readonly logger = new Logger(IdentityService.name);

  /** Hot-path cache: AE address → normalized hex pubkey. */
  private readonly addressToPubkey = new Map<string, string>();
  /** Hot-path cache: normalized hex pubkey → AE address. */
  private readonly pubkeyToAddress = new Map<string, string>();

  constructor(
    @InjectRepository(Account)
    private readonly accountRepo: Repository<Account>,
    @InjectRepository(RoomMembership)
    private readonly membershipRepo: Repository<RoomMembership>,
    @InjectRepository(RoomRetiredPubkey)
    private readonly retiredRepo: Repository<RoomRetiredPubkey>,
    @Inject(tgrConfig.KEY)
    private readonly config: ConfigType<typeof tgrConfig>,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /** The `Account.links` key resolved to a nostr pubkey (default `'nostr'`). */
  get provider(): string {
    return this.config.nostrLinkProvider;
  }

  // ── cache maintenance (called by IdentityBackfillService + reactive path) ──

  /**
   * Seed/update both cache directions for a resolved link. Removes any stale
   * reverse entry so a re-link to a different pubkey does not leave a dangling
   * `pubkey→address` mapping. No-op for a malformed pubkey.
   */
  setCacheEntry(address: string, pubkey: string): void {
    const hex = normalizePubkey(pubkey);
    if (!hex) return;
    const previous = this.addressToPubkey.get(address);
    if (previous && previous !== hex) {
      // Only drop the reverse entry if it still points back at this address.
      if (this.pubkeyToAddress.get(previous) === address) {
        this.pubkeyToAddress.delete(previous);
      }
    }
    this.addressToPubkey.set(address, hex);
    this.pubkeyToAddress.set(hex, address);
  }

  /** Forget an address (unlink / unparseable). Clears both directions. */
  clearCacheEntry(address: string): void {
    const previous = this.addressToPubkey.get(address);
    this.addressToPubkey.delete(address);
    if (previous && this.pubkeyToAddress.get(previous) === address) {
      this.pubkeyToAddress.delete(previous);
    }
  }

  /** Test/observability hook: number of cached address→pubkey entries. */
  get cacheSize(): number {
    return this.addressToPubkey.size;
  }

  // ── read API (hot path; cache-first, DB fall-through) ──────────────────────

  /**
   * Resolve an AE address to its normalized hex nostr pubkey, or `null` if the
   * account is unlinked / the stored value is unparseable.
   */
  async getPubkeyForAddress(address: string): Promise<string | null> {
    const cached = this.addressToPubkey.get(address);
    if (cached) return cached;

    const account = await this.accountRepo.findOne({
      where: { address },
      select: { address: true, links: true },
    });
    const hex = normalizePubkey(account?.links?.[this.provider]);
    if (!hex) return null;
    this.setCacheEntry(address, hex);
    return hex;
  }

  /**
   * Batch variant of {@link getPubkeyForAddress} for room-wide recomputes
   * (thousands of holders): one `IN (...)` read instead of one `findOne`
   * per member. The in-memory cache only stores resolved hits (a `null`
   * result is never cached, since it's a single-address cache miss most
   * callers hit at most once anyway) so this always queries for every
   * address not already cached, then seeds the cache for any hits.
   */
  async getPubkeysForAddresses(
    addresses: string[],
    manager?: EntityManager,
  ): Promise<Map<string, string | null>> {
    const result = new Map<string, string | null>();
    const uncached: string[] = [];

    for (const address of addresses) {
      const cached = manager ? undefined : this.addressToPubkey.get(address);
      if (cached) {
        result.set(address, cached);
      } else {
        uncached.push(address);
      }
    }

    if (uncached.length === 0) {
      return result;
    }

    const accounts = await (
      manager?.getRepository(Account) ?? this.accountRepo
    ).find({
      where: { address: In(uncached) },
      select: { address: true, links: true },
    });
    const accountByAddress = new Map(
      accounts.map((account) => [account.address, account]),
    );

    for (const address of uncached) {
      const hex = normalizePubkey(
        accountByAddress.get(address)?.links?.[this.provider],
      );
      if (hex && !manager) {
        this.setCacheEntry(address, hex);
      }
      result.set(address, hex ?? null);
    }

    return result;
  }

  /**
   * Reverse lookup: resolve a nostr pubkey (hex or npub) to the AE address whose
   * link normalizes to the same hex, or `null` if none. The input is normalized
   * first so an `npub` and its hex form resolve identically.
   */
  async getAddressForPubkey(pubkey: string): Promise<string | null> {
    const hex = normalizePubkey(pubkey);
    if (!hex) return null;

    const cached = this.pubkeyToAddress.get(hex);
    if (cached) return cached;

    // Cache miss: `links->>provider` may store the hex OR the npub form, so we
    // can't match on the raw value with one query. Narrow with a jsonb key
    // filter (only accounts that linked this provider) then normalize each
    // candidate in memory and compare to the target hex.
    const candidates = await this.accountRepo
      .createQueryBuilder('account')
      .select(['account.address', 'account.links'])
      .where(`account.links ? :provider`, { provider: this.provider })
      .getMany();

    for (const account of candidates) {
      const candidateHex = normalizePubkey(account.links?.[this.provider]);
      if (candidateHex === hex) {
        this.setCacheEntry(account.address, hex);
        return account.address;
      }
    }
    return null;
  }

  // ── reactive re-resolution ────────────────────────────────────────────────

  /**
   * React to an address↔nostr link change. `AddressLinksPluginSyncService` emits
   * `tgr.link.changed` ({@link TGR_LINK_CHANGED}) from its link/unlink handlers
   * (the one-line seam in its scope). We re-read `Account.links[<provider>]`,
   * re-normalize, and update the cache + `room_membership.member_pubkey` for that
   * address across all its rooms.
   *
   * We do NOT re-emit `tgr.link.changed` here: the eligibility service (Task 06,
   * req §6) consumes the SAME event independently and recomputes eligibility,
   * re-reading the resolved pubkey through this service — so a single emit fans
   * out to both consumers. Re-emitting would loop this handler. We also do NOT
   * publish to the relay (Task 10 owns that).
   */
  @OnEvent(TGR_LINK_CHANGED, { async: true, promisify: true })
  async onLinkChanged(payload: TgrLinkChangedPayload): Promise<void> {
    const address = payload?.address;
    if (!address) return;
    // emit:false — this WAS the link event; Task 06 already received it too.
    await this.reresolveAddress(address, { emit: false });
  }

  /**
   * Re-read the link for `address`, update the cache + every `room_membership`
   * row for that member, and (optionally) fan out the re-evaluation signal.
   *
   * Linked  → set `member_pubkey` to the normalized hex on all rows.
   * Unlinked / unparseable → null `member_pubkey` (unlinked invariant: nothing
   * else on the row — eligibility / relay_state — is touched here; Task 06/10
   * apply the invariant downstream).
   *
   * @param options.emit when `true` (default) emit `tgr.link.changed` so the
   *   eligibility pipeline (Task 06) re-evaluates. The `@OnEvent` handler passes
   *   `false` because the originating event already reached Task 06; direct
   *   callers (e.g. a backfill correction) pass the default `true` so the change
   *   still fans out. This satisfies Task 05 req §5 ("trigger membership re-sync")
   *   without redefining the canonical `tgr.eligibility.changed` payload (owned by
   *   Task 06) — see the NOTE in the class doc.
   */
  async reresolveAddress(
    address: string,
    options: { emit?: boolean } = {},
  ): Promise<void> {
    const emit = options.emit ?? true;

    const account = await this.accountRepo.findOne({
      where: { address },
      select: { address: true, links: true },
    });
    const hex = normalizePubkey(account?.links?.[this.provider]);

    if (hex) {
      this.setCacheEntry(address, hex);
    } else {
      this.clearCacheEntry(address);
    }

    // Mirror onto the desired-state ledger for this member across all rooms.
    // Validation discipline: `hex` is HEX64-valid or null — never malformed.
    await this.setMemberPubkey({ member_address: address }, hex ?? null);

    if (hex) {
      this.logger.log(`Link resolved: ${address} -> ${hex.slice(0, 8)}…`);
    } else {
      this.logger.log(`Link cleared (unlinked/unparseable): ${address}`);
    }

    if (emit) {
      const payload: TgrLinkChangedPayload = { address };
      this.eventEmitter.emit(TGR_LINK_CHANGED, payload);
    }
  }

  /**
   * The only writer of `room_membership.member_pubkey`. In the same statement it
   * records each key it replaces in `room_retired_pubkey`: nothing else would ever
   * remove that key from the relay, so the member would keep the seat after selling.
   */
  async setMemberPubkey(
    target: MembershipPubkeyTarget,
    memberPubkey: string | null,
    values: MembershipRowValues = {},
    manager?: EntityManager,
  ): Promise<RetiredMemberPubkey[]> {
    const [targetColumn, targetValue] =
      'id' in target
        ? ['id', target.id]
        : ['member_address', target.member_address];
    const params: unknown[] = [targetValue, memberPubkey];
    const assignments = ['member_pubkey = $2::varchar', 'updated_at = now()'];
    for (const column of ROW_VALUE_COLUMNS) {
      if (values[column] !== undefined) {
        params.push(values[column]);
        assignments.push(`${column} = $${params.length}`);
      }
    }
    const membership = quotedTable(this.membershipRepo.metadata);
    const retired = quotedTable(this.retiredRepo.metadata);

    // FOR UPDATE makes `prev` the version this UPDATE overwrites, even when a
    // concurrent writer committed in between.
    const memberships =
      manager?.getRepository(RoomMembership) ?? this.membershipRepo;
    const rows: Array<{
      sale_address: string;
      member_address: string;
      pubkey: string;
      relay_state: RoomMembershipRelayState;
    }> = await memberships.query(
      `WITH prev AS (
         SELECT id, sale_address, member_address, member_pubkey, relay_state
         FROM ${membership}
         WHERE ${targetColumn} = $1
         ORDER BY id
         FOR UPDATE
       ), upd AS (
         UPDATE ${membership} m
         SET ${assignments.join(', ')}
         FROM prev
         WHERE m.id = prev.id
         RETURNING prev.sale_address, prev.member_address,
           prev.member_pubkey AS old_pubkey, prev.relay_state AS old_relay_state
       ), changed AS (
         SELECT * FROM upd
         WHERE old_pubkey IS NOT NULL AND old_pubkey IS DISTINCT FROM $2::varchar
       ), recorded AS (
         INSERT INTO ${retired} AS r (sale_address, pubkey, member_address)
         SELECT sale_address, old_pubkey, member_address FROM changed
         ON CONFLICT (sale_address, pubkey) DO UPDATE
         SET member_address = EXCLUDED.member_address,
             retired_at = now(),
             retire_count = r.retire_count + 1
       )
       SELECT sale_address, member_address, old_pubkey AS pubkey,
         old_relay_state AS relay_state
       FROM changed`,
      params,
    );

    const retiredKeys = rows.map((row) => ({
      saleAddress: row.sale_address,
      memberAddress: row.member_address,
      pubkey: row.pubkey,
      relayState: row.relay_state,
    }));
    if (manager) return retiredKeys;
    for (const key of retiredKeys) {
      // A `removed` row's 9001 already succeeded; reconciliation still checks it.
      if (key.relayState === 'removed') continue;
      const payload: TgrPubkeyRetiredPayload = {
        saleAddress: key.saleAddress,
        memberAddress: key.memberAddress,
        pubkey: key.pubkey,
      };
      this.eventEmitter.emit(TGR_PUBKEY_RETIRED, payload);
    }
    return retiredKeys;
  }
}
