import {
  Inject,
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  finalizeEvent,
  getPublicKey,
  nip19,
  Relay,
  type Event as NostrEvent,
  type EventTemplate,
  type Filter,
} from 'nostr-tools';
import WebSocket from 'ws';
import tgrConfig, { isRelayConfigured } from '../config/tgr.config';
import { firstHTag, NIP29_KIND, type Nip29Template } from './nip29';
import type { PublishResult, RelayWriter } from './relay-writer.contract';
import { authenticateRelay } from './relay-auth';
import { verifyRelayAdminIdentity } from './relay-admin-identity';
import { isRelayAdminReject } from '../queues/publish-policy';
import { TGR_RELAY_READY } from '../events';
import {
  incrementPublishFailed,
  incrementPublishOk,
  incrementRelayReconnect,
  setRelayWriterConnected,
} from '../observability/tgr-metrics';

export { PublishResult, RelayWriter } from './relay-writer.contract';
export { RELAY_WRITER } from './relay-writer.contract';

// nostr-tools' `Relay` reads the global `WebSocket` at connect time. Node 21+
// ships one, but install the `ws` implementation when missing so the worker
// runs on older runtimes too. Idempotent — safe at module load.
if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'undefined') {
  (globalThis as { WebSocket?: unknown }).WebSocket = WebSocket;
}

const nowSec = (): number => Math.floor(Date.now() / 1000);

/**
 * Steady-state reconnect cadence under a SUSTAINED relay outage (10 min). The
 * capped-exponential backoff ramps from `relayHealthPauseSec` up to this, so a
 * blip recovers fast while a long outage retries quietly every ~10 min instead of
 * crashing the API or flooding the logs.
 */
const RELAY_RECONNECT_MAX_MS = 10 * 60 * 1000;

/** Relay-served `39001` admin and `39002` member kinds we read. */
const KIND_GROUP_ADMINS = 39001;
const KIND_GROUP_MEMBERS = 39002;

/**
 * Long-lived, relay-admin-authed write client for `groups_relay` (Task 07 §1).
 *
 * WORKER PROCESS ONLY. Holds the single connection through which every NIP-29
 * publish flows (the `publish-nip29` processor is the sole producer). It owns:
 *   - connect + NIP-42 AUTH and verify the bot against the NIP-11 admin pubkey,
 *   - reconnect-with-backoff + an `isHealthy()` gate (the processor pauses the
 *     queue while unhealthy rather than burning retries),
 *   - `publish(template)` finalize+sign+publish that waits for the relay ACK up
 *     to `publishAckTimeoutMs` and distinguishes ok / reject / timeout,
 *   - `fetchGroupMembers` / `fetchGroupAdmins` / `fetchGroupCreators` one-shot
 *     `39002` / `39001` / `9007` reads of a group.
 *
 * It holds NO desired-state and NO membership cache. The nsec is decoded once and
 * NEVER logged (only the pubkey is).
 */
@Injectable()
export class RelayWriterService
  implements RelayWriter, OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(RelayWriterService.name);

  private readonly sk: Uint8Array;
  /** Bot/relay-admin public key (safe to log). */
  readonly pubkey: string;

  private relay?: Relay;
  private connecting?: Promise<void>;
  private healthy = false;
  private adminRejected = false;
  private shuttingDown = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempts = 0;
  private healthWatchdog?: ReturnType<typeof setInterval>;

  constructor(
    @Inject(tgrConfig.KEY)
    private readonly config: ConfigType<typeof tgrConfig>,
    private readonly eventEmitter: EventEmitter2,
  ) {
    if (!isRelayConfigured(this.config)) {
      // Relay not configured (worker mode removed — see `deworker-plan.md`): stay
      // dormant. Assign placeholder keys; onModuleInit() opens no socket and
      // isHealthy() stays false, so the publish queue never drains. Nothing
      // enqueues publishes when the relay is unconfigured anyway.
      this.sk = new Uint8Array();
      this.pubkey = '';
      return;
    }
    // Relay vars ARE set; decode the admin nsec. A SET-but-INVALID nsec must NOT
    // crash the API at boot — degrade to dormant (publish nothing) and log loudly,
    // exactly as if the relay were unconfigured. onModuleInit() gates on `pubkey`.
    const nsec = this.config.nostrBotNsec as string;
    try {
      const decoded = nip19.decode(nsec);
      if (decoded.type !== 'nsec') {
        throw new Error('not an nsec');
      }
      this.sk = decoded.data;
      this.pubkey = getPublicKey(this.sk);
    } catch {
      this.logger.error(
        'TG_BOT_NSEC is set but is not a valid bech32 nsec — relay WRITER disabled. ' +
          'The HTTP API + chain indexer still run; fix TG_BOT_NSEC to enable NIP-29 publishing.',
      );
      this.sk = new Uint8Array();
      this.pubkey = '';
    }
  }

  async onModuleInit(): Promise<void> {
    // Relay-gated: dormant unless a relay is configured AND the admin key is valid
    // (an invalid TG_BOT_NSEC leaves `pubkey` empty — see the constructor).
    if (!isRelayConfigured(this.config) || !this.pubkey) {
      return;
    }
    // Connect in the BACKGROUND — `onModuleInit` must NOT await the relay, because
    // Nest runs init hooks inside `app.init()` and `app.listen()` blocks until they
    // all resolve. A relay that accepts the socket but never completes NIP-42 AUTH
    // would hang `ensureConnected()` here with no timeout, and the HTTP API +
    // indexer would never start (port never opens). Firing it detached lets the
    // server boot immediately; connect failures/hangs converge via
    // `scheduleReconnect()` + the health watchdog. (`authenticate()` is also bounded
    // by a timeout so the connect always settles and can recover.)
    void this.connectInitial();
    this.startHealthWatchdog();
  }

  /** Initial relay connect, run detached from bootstrap (see {@link onModuleInit}). */
  private async connectInitial(): Promise<void> {
    try {
      await this.ensureConnected();
      this.logger.log(
        `relay writer ready: ${this.config.nostrRelayUrl} as bot ${this.shortPk()}`,
      );
    } catch (e) {
      this.logger.error(
        `initial relay connect failed (${(e as Error)?.message}); will retry`,
      );
      this.scheduleReconnect();
    }
  }

  /**
   * Safety net against a wedged-unhealthy writer. `healthy` can be flipped false
   * without a socket-close (e.g. a publish ACK timeout), and when the publish queue
   * is paused there are no publishes to drive a recovery — so nothing would ever
   * call `scheduleReconnect` and the writer would stay unhealthy forever (queue
   * permanently paused). This periodic check forces a reconnect whenever we're
   * unhealthy with no reconnect already in flight, so health always recovers on its
   * own. `.unref()` so it never keeps the process alive.
   */
  private startHealthWatchdog(): void {
    const everyMs = Math.max(1, this.config.relayHealthPauseSec) * 1000;
    this.healthWatchdog = setInterval(() => {
      if (
        this.shuttingDown ||
        this.isHealthy() ||
        this.connecting ||
        this.reconnectTimer
      ) {
        return;
      }
      this.logger.warn(
        'relay writer unhealthy with no reconnect pending — forcing reconnect',
      );
      this.scheduleReconnect();
    }, everyMs);
    this.healthWatchdog.unref?.();
  }

  onApplicationShutdown(): void {
    this.shuttingDown = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    if (this.healthWatchdog) {
      clearInterval(this.healthWatchdog);
      this.healthWatchdog = undefined;
    }
    this.relay?.close();
    this.relay = undefined;
    this.healthy = false;
    setRelayWriterConnected(false); // Task 15 observability (additive).
  }

  /** Connected, authenticated and verified as relay admin (gates the queue). */
  isHealthy(): boolean {
    return this.healthy && !!this.relay?.connected;
  }

  /**
   * Finalize+sign+publish a template and wait for the relay ACK up to
   * `publishAckTimeoutMs`. Resolves a discriminated result; NEVER throws on a
   * relay-level reject/timeout (the processor decides retry vs. terminal vs.
   * already-exists from the reason string).
   */
  async publish(template: Nip29Template): Promise<PublishResult> {
    const relay = await this.ensureConnected();
    const event = finalizeEvent(
      {
        kind: template.kind,
        created_at: nowSec(),
        tags: template.tags,
        content: template.content ?? '',
      },
      this.sk,
    );

    try {
      // nostr-tools' relay.publish() resolves with the relay reason on OK:true
      // and rejects with the reason on OK:false; it has its own publishTimeout
      // (set to ours on connect) but we also race a hard timeout to classify a
      // missing ACK distinctly from a rejection.
      await this.withTimeout(
        relay.publish(event as NostrEvent),
        this.config.publishAckTimeoutMs,
      );
      incrementPublishOk(); // Task 15 observability (additive, no behavior change).
      return { ok: true, id: event.id };
    } catch (e) {
      const timedOut = e instanceof PublishTimeoutError;
      const reason =
        typeof e === 'string' ? e : ((e as Error)?.message ?? 'publish failed');
      const adminRejected = isRelayAdminReject(reason);
      if (adminRejected) this.adminRejected = true;
      // Task 15 observability (additive): count the failure (+ ACK timeout when
      // it was a timeout — handled inside incrementPublishFailed).
      incrementPublishFailed(timedOut);
      if (timedOut || adminRejected) {
        // A missing ACK or denied admin authority makes the whole connection
        // unfit for publishing. Neither necessarily closes the socket, so arm
        // recovery explicitly. Reconnects re-check admin identity before the
        // queue can resume, with capped backoff while setup remains incomplete.
        this.markUnhealthy(timedOut ? 'publish ACK timeout' : reason);
        this.scheduleReconnect();
      }
      return { ok: false, id: event.id, reason, timedOut };
    }
  }

  /**
   * One-shot read of a group's current members from the relay-signed `39002`
   * (Task 07 §1.5). NOT a live subscription (the kind-9/11 message subscriber is
   * Task 14). Task 11 calls this instead of opening its own connection.
   */
  async fetchGroupMembers(groupId: string): Promise<Set<string>> {
    return this.fetchTaggedPubkeys(KIND_GROUP_MEMBERS, groupId, 'membership');
  }

  /**
   * One-shot read of a group's admins from the relay-signed `39001`. A `9006`
   * does not rebuild `39001`, so it can still list someone demoted that way.
   */
  async fetchGroupAdmins(groupId: string): Promise<Set<string>> {
    return this.fetchTaggedPubkeys(KIND_GROUP_ADMINS, groupId, 'admin');
  }

  /**
   * The relay keeps the accepted `9007` and refuses any later one for the id, so
   * its author created the group. `#h` also matches a `9007` the relay keyed to
   * another group through an earlier `h` tag, so those are skipped.
   */
  async fetchGroupCreators(groupId: string): Promise<Set<string>> {
    const creators = new Set<string>();
    const filter: Filter = {
      kinds: [NIP29_KIND.CREATE_GROUP],
      '#h': [groupId],
    };
    // The relay returns only the newest `max_limit` events per filter, so decoy
    // 9007s that also tag this id could push ours out of the first filter. No
    // `limit` on either: the relay applies the smallest one to every filter.
    await this.readOnce(
      [filter, { ...filter, authors: [this.pubkey] }],
      'creator',
      (event) => {
        if (firstHTag(event) === groupId) {
          creators.add(event.pubkey);
        }
      },
    );
    return creators;
  }

  async fetchGroupMetadata(groupId: string): Promise<string[][] | null> {
    let latest: NostrEvent | undefined;
    await this.readOnce(
      [{ kinds: [39000], authors: [this.pubkey], '#d': [groupId] }],
      'metadata',
      (event) => {
        if (
          event.pubkey !== this.pubkey ||
          event.tags.find(([key]) => key === 'd')?.[1] !== groupId
        )
          return;
        if (
          !latest ||
          event.created_at > latest.created_at ||
          (event.created_at === latest.created_at && event.id < latest.id)
        ) {
          latest = event;
        }
      },
    );
    return latest?.tags ?? null;
  }

  /** Collect the `p` pubkeys of a relay-signed `#d:[groupId]` list event. */
  private async fetchTaggedPubkeys(
    kind: number,
    groupId: string,
    label: string,
  ): Promise<Set<string>> {
    const pubkeys = new Set<string>();
    await this.readOnce(
      [{ kinds: [kind], '#d': [groupId] }],
      label,
      (event) => {
        for (const tag of event.tags) {
          if (tag[0] === 'p' && typeof tag[1] === 'string') {
            pubkeys.add(tag[1]);
          }
        }
      },
    );
    return pubkeys;
  }

  /** `REQ` the filters, hand each event to `onevent`, close the sub at EOSE. */
  private async readOnce(
    filters: Filter[],
    label: string,
    onevent: (event: NostrEvent) => void,
  ): Promise<void> {
    const relay = await this.ensureConnected();

    return await new Promise<void>((resolve, reject) => {
      let settled = false;
      let received = false;
      const finish = (error?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        try {
          sub.close();
        } catch {
          // already closed
        }
        if (error) reject(error);
        else resolve();
      };

      const timer = setTimeout(() => {
        // Same as a publish ACK timeout: the socket may be dead without ever
        // closing, and only a reconnect finds out. One that sent events is alive.
        if (this.relay === relay && !received) {
          this.markUnhealthy(`${label} read timed out`);
          this.scheduleReconnect();
        }
        finish(new Error(`Relay ${label} read timed out`));
      }, this.config.publishAckTimeoutMs);
      timer.unref?.();

      const sub = relay.subscribe(filters, {
        // Our deadline must reject before nostr-tools synthesizes EOSE.
        eoseTimeout: this.config.publishAckTimeoutMs + 1000,
        onevent: (event) => {
          received = true;
          onevent(event);
        },
        oneose: () => finish(),
        onclose: (reason) =>
          finish(new Error(`Relay ${label} read failed: ${reason}`)),
      });
    });
  }

  // ---- connection lifecycle -------------------------------------------------

  /** Connect (and AUTH) if not already; returns the live relay. Idempotent. */
  private async ensureConnected(): Promise<Relay> {
    if (this.relay?.connected && this.healthy) {
      return this.relay;
    }
    if (!this.connecting) {
      this.connecting = this.openConnection().finally(() => {
        this.connecting = undefined;
      });
    }
    await this.connecting;
    if (!this.relay) {
      throw new Error('relay not connected');
    }
    return this.relay;
  }

  private async openConnection(): Promise<void> {
    const url = this.config.nostrRelayUrl;
    if (!url) {
      throw new Error('TG_RELAY_URL is required in worker mode');
    }

    let relay: Relay;
    try {
      // Bound the WS connect: a host that accepts the TCP socket but never completes
      // the WebSocket upgrade (a half-open/non-relay listener) would otherwise leave
      // `Relay.connect()` pending forever. A timeout lets `ensureConnected()` settle
      // so the reconnect/backoff loop can recover instead of wedging.
      relay = await this.withTimeout(
        Relay.connect(url),
        this.config.publishAckTimeoutMs,
      );
    } catch (e) {
      const reason = typeof e === 'string' ? e : (e as Error)?.message;
      throw new Error(`failed to connect to ${url} (${reason})`);
    }

    // Align the library's per-publish timeout with ours so its internal ACK
    // wait and our `withTimeout` race agree.
    relay.publishTimeout = this.config.publishAckTimeoutMs;

    relay.onclose = (): void => {
      if (this.shuttingDown) {
        return;
      }
      this.logger.warn('relay connection closed; scheduling reconnect');
      this.markUnhealthy('socket closed');
      this.scheduleReconnect();
    };
    relay.onnotice = (msg: string): void => {
      this.logger.debug(`relay NOTICE: ${msg}`);
    };

    this.relay = relay;

    // The challenge arrives after the websocket handshake. Do not mark a
    // connection healthy until authentication is acknowledged.
    try {
      await this.authenticate(relay);
      // A valid NIP-42 identity may still be the wrong admin key. Never drain
      // the publish queue until the relay's advertised admin identity matches.
      await verifyRelayAdminIdentity(
        this.config,
        this.pubkey,
        this.adminRejected,
      );
      if (this.shuttingDown || !relay.connected || this.relay !== relay) {
        throw new Error('relay disconnected during admin verification');
      }
    } catch (error) {
      // This is our own close, not a fresh outage. Let the caller schedule the
      // existing capped reconnect backoff once, after this attempt settles.
      relay.onclose = null;
      relay.close();
      throw error;
    }

    this.healthy = true;
    this.reconnectAttempts = 0;
    setRelayWriterConnected(true); // Task 15 observability (additive).
    this.eventEmitter.emit(TGR_RELAY_READY);
  }

  /**
   * Respond to the relay's NIP-42 AUTH challenge with a signed kind-22242. The
   * bot must be the relay admin (D7). Missing or rejected AUTH fails closed.
   */
  private async authenticate(relay: Relay): Promise<void> {
    await authenticateRelay(
      relay,
      async (evt: EventTemplate) => finalizeEvent(evt, this.sk),
      this.config.publishAckTimeoutMs,
    );
    this.logger.debug('NIP-42 authenticated as bot');
  }

  private markUnhealthy(reason: string): void {
    if (this.healthy) {
      this.logger.warn(`relay unhealthy: ${reason}`);
    }
    this.healthy = false;
    setRelayWriterConnected(false); // Task 15 observability (additive).
  }

  private scheduleReconnect(): void {
    if (this.shuttingDown || this.reconnectTimer) {
      return;
    }
    this.reconnectAttempts += 1;
    incrementRelayReconnect(); // Task 15 observability (additive).
    // Capped exponential backoff: quick early retries recover a transient blip
    // fast, then it settles to a steady ~10-minute cadence under a SUSTAINED relay
    // outage (so we never crash the API and never flood the logs — the relay being
    // offline only means NIP-29 publishing pauses; the HTTP API + indexer keep
    // running). Floored at the health-pause window so we never hammer a dead relay.
    const base = Math.max(1, this.config.relayHealthPauseSec) * 1000;
    const delay = Math.min(
      base * Math.pow(2, this.reconnectAttempts - 1),
      RELAY_RECONNECT_MAX_MS,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.reconnect();
    }, delay);
    // `.unref()` so a pending reconnect backoff (up to RELAY_RECONNECT_MAX_MS)
    // never keeps the process alive — mirrors the equivalent timer in
    // relay-subscriber.service.ts and this file's own healthWatchdog.
    this.reconnectTimer.unref?.();
  }

  private async reconnect(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    const previous = this.relay;
    this.relay = undefined;
    if (previous) {
      // nostr-tools fires onclose even for our own close(); left attached, it
      // would schedule another reconnect after every reconnect.
      previous.onclose = null;
    }
    // That also skips onclose's markUnhealthy; without it the new socket
    // would count as healthy before it authenticates.
    this.markUnhealthy('reconnecting');
    try {
      previous?.close();
    } catch {
      // ignore
    }
    try {
      await this.ensureConnected();
      this.logger.log('relay reconnected');
    } catch (e) {
      this.logger.error(
        `relay reconnect failed (${(e as Error)?.message}); retrying`,
      );
      this.scheduleReconnect();
    }
  }

  private shortPk(): string {
    return this.pubkey.slice(0, 8);
  }

  private withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new PublishTimeoutError(ms)), ms);
      timer.unref?.();
      p.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  }
}

/** Thrown when a publish ACK does not arrive within `publishAckTimeoutMs`. */
export class PublishTimeoutError extends Error {
  constructor(ms: number) {
    super(`relay ACK timed out after ${ms}ms`);
    this.name = 'PublishTimeoutError';
  }
}
