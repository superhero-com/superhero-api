import { InjectQueue, Process, Processor } from '@nestjs/bull';
import {
  Inject,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Job, Queue } from 'bull';
import tgrConfig from '../config/tgr.config';
import { prefixQueue } from '../config/queue-prefix';
import {
  TGR_GROUP_MISSING,
  TGR_PUBLISH_ACK,
  type TgrGroupMissingPayload,
  type TgrPublishAckPayload,
} from '../events';
import {
  createGroup,
  editMetadata,
  matchesRoomMetadata,
  NIP29_KIND,
  ROOM_ABOUT,
} from '../nostr/nip29';
import { isConfiguredAdmin, parseRoomAdmins } from '../nostr/room-admins';
import {
  mayPublish,
  type PublishRoom,
  PublishRoomStore,
} from './publish-room.store';
import { RELAY_WRITER } from '../nostr/relay-writer.contract';
import type { RelayWriter } from '../nostr/relay-writer.contract';
import type { PublishNip29Job } from './publish-nip29.types';
import {
  isAlreadyExists,
  isDeletedGroupReject,
  isGroupNotFound,
  isRelayAdminReject,
  isTerminalReject,
  pubkeyFromTags,
  TerminalPublishError,
} from './publish-policy';
import { TokenBucket } from './token-bucket';

function roomMetadata(room: PublishRoom) {
  return {
    name: room.symbol,
    about: ROOM_ABOUT,
    isPrivate: room.is_private ?? null,
  };
}

/** Resolved queue name (`worker:publish-nip29`) — registered worker-side. */
export const PUBLISH_NIP29_QUEUE = prefixQueue('publish-nip29', 'worker');

/**
 * Concurrency must be a decorator-time constant; default to §18's `2`. The actual
 * runtime cap on parallel ACK waits comes from `TG_PUBLISH_CONCURRENCY`; the
 * token-bucket then smooths the publish rate across those slots.
 */
export const PUBLISH_NIP29_CONCURRENCY = Number(
  process.env.TG_PUBLISH_CONCURRENCY || 2,
);

/**
 * Consumer for `worker:publish-nip29` (Task 07 §4).
 *
 * The single publish path: take a token-bucket slot, publish through the
 * relay-admin connection, wait for the relay ACK, classify the outcome, and emit
 * `tgr.publish.ack` exactly once per settled job. This is the SOLE owner of the
 * `tgr.publish.ack` emit; Tasks 10/11 consume that event — they never read ACKs.
 *
 * Idempotency is relay-owned (no process-local cache): a duplicate `9007` of
 * ours resolves successfully via the already-exists predicate (§6.2). Retry/backoff
 * is configured on the enqueued job (`attempts` + capped-exponential `backoff`);
 * terminal rejects fail fast without exhausting retries.
 */
@Processor(PUBLISH_NIP29_QUEUE)
export class PublishNip29Processor
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(PublishNip29Processor.name);
  private readonly bucket: TokenBucket;
  private readonly admins: string[];
  private resumeTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    @Inject(RELAY_WRITER)
    private readonly relay: RelayWriter,
    private readonly eventEmitter: EventEmitter2,
    @Inject(tgrConfig.KEY)
    private readonly config: ConfigType<typeof tgrConfig>,
    @InjectQueue(PUBLISH_NIP29_QUEUE)
    private readonly queue: Queue<PublishNip29Job>,
    private readonly rooms: PublishRoomStore,
  ) {
    // One shared bucket per worker (across all concurrency slots), §4.
    this.bucket = new TokenBucket(this.config.publishRatePerSec);
    this.admins = parseRoomAdmins(this.config.nostrRoomAdmins);
  }

  /**
   * Clear a STALE pause on boot. {@link pauseForOutage} pauses the queue in Redis
   * (durable) but the resume loop ({@link armResume}/{@link tryResume}) is purely
   * in-memory — so if the process restarts while the queue is paused, the pause
   * survives in Redis with no live timer to lift it, and the queue stays paused
   * FOREVER (every publish — room creates + member adds — backs up unprocessed).
   * Resuming here is idempotent and safe: if the relay is genuinely down, the first
   * publish fails and `pauseForOutage` re-pauses WITH a fresh in-memory resume loop
   * that this live process will honor. Runs after `onModuleInit` (the relay writer
   * has connected by `OnApplicationBootstrap`).
   */
  async onApplicationBootstrap(): Promise<void> {
    try {
      if (await this.queue.isPaused()) {
        const counts = await this.queue.getJobCounts();
        await this.queue.resume();
        this.logger.warn(
          `resumed a stale-paused publish queue on boot ` +
            `(${JSON.stringify(counts)} — these were stuck unprocessed)`,
        );
      }
    } catch (e) {
      this.logger.warn(
        `failed to check/resume queue on boot: ${(e as Error)?.message}`,
      );
    }
  }

  @Process({ concurrency: PUBLISH_NIP29_CONCURRENCY })
  async process(job: Job<PublishNip29Job>): Promise<{ id?: string }> {
    const { groupId, meta } = job.data;
    let { template } = job.data;
    const saleAddress = meta?.saleAddress ?? groupId;
    const pubkey = pubkeyFromTags(template.tags);

    // Health gating (§1.3 / §4): if the relay is down, pause the queue for the
    // configured window and re-throw so Bull re-attempts AFTER the pause — we do
    // NOT retry-spin against a dead socket.
    if (!this.relay.isHealthy()) {
      await this.pauseForOutage();
      throw new Error('relay unhealthy; paused publishes');
    }

    // Token-bucket rate limit, shared across the worker's concurrency slots.
    await this.bucket.take();

    const removing = template.kind === NIP29_KIND.REMOVE_USER;
    const room = await this.rooms.load(
      saleAddress,
      removing ? pubkey : undefined,
      template.kind === NIP29_KIND.CREATE_GROUP ||
        template.kind === NIP29_KIND.EDIT_METADATA,
    );
    if (!mayPublish(room, job.data)) return {};
    if (
      removing ||
      template.kind === NIP29_KIND.PUT_USER ||
      template.kind === NIP29_KIND.SET_ROLES
    ) {
      const members = template.tags.filter(([key]) => key === 'p');
      if (!pubkey || members.length !== 1) return {};
      const demoting =
        template.kind === NIP29_KIND.SET_ROLES &&
        !members[0].slice(2).includes('admin');
      if (
        (removing || demoting) &&
        (pubkey === this.relay.pubkey || isConfiguredAdmin(pubkey, this.admins))
      ) {
        return {};
      }
    }

    if (template.kind === NIP29_KIND.CREATE_GROUP) {
      const recovery =
        !!room.nostr_room_created_at ||
        template.tags.some(([key]) => key === 'private');
      template = createGroup(groupId, {
        ...roomMetadata(room),
        isPrivate: room.is_private ?? recovery,
      });
    } else if (template.kind === NIP29_KIND.EDIT_METADATA) {
      template = editMetadata(groupId, roomMetadata(room));
    }

    const result = await this.relay.publish(template);

    const success = () => {
      this.emitAck(saleAddress, template.kind, pubkey, true, {
        roomCreatedAt: room.nostr_room_created_at,
        reseed: meta?.reseed,
      });
      return { id: result.id };
    };
    if (result.ok) return success();

    const reason = result.reason ?? 'publish failed';

    // Reject classification ---------------------------------------------------
    if (isAlreadyExists(reason)) {
      if (template.kind === NIP29_KIND.CREATE_GROUP) {
        return this.settleExistingGroup(
          job,
          groupId,
          saleAddress,
          result.id,
          room.nostr_room_created_at,
        );
      }
      // Resumable-backfill no-op (§6.2): treat as success, do not retry.
      this.logger.debug(
        `publish kind ${template.kind} for ${groupId}: already exists (no-op)`,
      );
      return success();
    }

    if (isTerminalReject(reason)) {
      // An admin rejection affects the whole connection, not just this room.
      // The writer re-verifies admin identity on reconnect before health returns.
      if (isRelayAdminReject(reason)) {
        await this.pauseForOutage();
      }
      const blocked =
        template.kind === NIP29_KIND.CREATE_GROUP &&
        isDeletedGroupReject(reason)
          ? 'burned'
          : undefined;
      // Permanent (D7 / 9008-deleted): fail fast, ack false. The ACK consumer
      // logs a blocked room, so it is not logged twice.
      if (!blocked) {
        this.logger.error(
          `terminal publish reject kind ${template.kind} for ${groupId}: ${reason}`,
        );
      }
      // Bull retries any thrown error unless the job is discarded.
      job.discard();
      this.emitAck(saleAddress, template.kind, pubkey, false, { blocked });
      throw new TerminalPublishError(reason);
    }

    if (isGroupNotFound(reason)) {
      // Even a successful removal establishes that the room lost its confirmation.
      if (template.kind !== NIP29_KIND.DELETE_GROUP) {
        await this.eventEmitter.emitAsync(TGR_GROUP_MISSING, {
          saleAddress,
        } satisfies TgrGroupMissingPayload);
      }
      if (
        template.kind === NIP29_KIND.REMOVE_USER ||
        template.kind === NIP29_KIND.DELETE_GROUP
      ) {
        this.logger.debug(
          `group ${groupId} not found for kind ${template.kind} — absence already satisfied`,
        );
        return success();
      }
      job.discard();
      this.logger.debug(
        `group ${groupId} missing on relay → requested re-create; kind ${template.kind} deferred (member stays pending)`,
      );
      this.emitAck(saleAddress, template.kind, pubkey, false);
      throw new Error(reason);
    }

    // ACK timeout: pause the queue (relay likely unreachable) before failing so
    // Bull's backoff doesn't fire into a dead relay.
    if (result.timedOut) {
      await this.pauseForOutage();
    }

    return this.failRetryable(
      job,
      template.kind,
      groupId,
      saleAddress,
      reason,
      pubkey,
    );
  }

  /**
   * The relay says "Group already exists" to any key, so the group is ours only
   * when its stored `9007` is. Adopting another key's group would seat holders in
   * a room that key administers.
   */
  private async settleExistingGroup(
    job: Job<PublishNip29Job>,
    groupId: string,
    saleAddress: string,
    id: string,
    roomCreatedAt: Date,
  ): Promise<{ id?: string }> {
    const kind = NIP29_KIND.CREATE_GROUP;
    let creators: Set<string>;
    try {
      creators = await this.relay.fetchGroupCreators(groupId);
    } catch (e) {
      return this.failRetryable(
        job,
        kind,
        groupId,
        saleAddress,
        `group creator read failed: ${(e as Error)?.message ?? e}`,
      );
    }
    if ([...creators].some((pk) => pk !== this.relay.pubkey)) {
      job.discard();
      this.emitAck(saleAddress, kind, undefined, false, {
        blocked: 'squatted',
      });
      throw new TerminalPublishError(
        `group ${groupId} was created by another key`,
      );
    }
    if (creators.size > 0) {
      try {
        if (!(await this.reconcileMetadata(job, saleAddress, roomCreatedAt))) {
          return {};
        }
      } catch (error) {
        return this.failRetryable(
          job,
          kind,
          groupId,
          saleAddress,
          `group metadata reconciliation failed: ${(error as Error)?.message ?? error}`,
        );
      }
      this.emitAck(saleAddress, kind, undefined, true, {
        roomCreatedAt,
        reseed: job.data.meta?.reseed,
      });
      return { id };
    }
    // Anyone can delete a 9007 through the relay, ours included, so an empty read
    // never blocks: the room fails and is requested again later.
    return this.failRetryable(
      job,
      kind,
      groupId,
      saleAddress,
      'group exists but its 9007 is not readable',
    );
  }

  private async reconcileMetadata(
    job: Job<PublishNip29Job>,
    saleAddress: string,
    roomCreatedAt: Date,
  ): Promise<boolean> {
    const { groupId } = job.data;
    const current = await this.relay.fetchGroupMetadata(groupId);
    const load = async () => {
      const room = await this.rooms.load(saleAddress, undefined, true);
      return mayPublish(room, job.data) &&
        room.nostr_room_created_at?.getTime() === roomCreatedAt?.getTime()
        ? room
        : undefined;
    };
    let room = await load();
    if (!room) return false;
    if (matchesRoomMetadata(current, roomMetadata(room))) return true;

    // A queued edit cannot carry proof of ownership across a recovery.
    await this.bucket.take();
    room = await load();
    if (!room) return false;
    const desired = roomMetadata(room);
    if (matchesRoomMetadata(current, desired)) return true;
    const result = await this.relay.publish(editMetadata(groupId, desired));
    if (!result.ok && !isAlreadyExists(result.reason)) {
      if (result.timedOut || isRelayAdminReject(result.reason)) {
        await this.pauseForOutage();
      }
      throw new Error(result.reason ?? 'metadata edit rejected');
    }
    // Relay state can lag the ACK. Let Bull back off before another verification.
    const served = await this.relay.fetchGroupMetadata(groupId);
    if (!matchesRoomMetadata(served, desired)) {
      throw new Error('39000 does not confirm the requested metadata');
    }
    return true;
  }

  /** Throw so Bull retries; ack the failure only once retries are exhausted. */
  private failRetryable(
    job: Job<PublishNip29Job>,
    kind: number,
    groupId: string,
    saleAddress: string,
    reason: string,
    pubkey?: string,
  ): never {
    if (this.isLastAttempt(job)) {
      this.logger.error(
        `publish kind ${kind} for ${groupId} exhausted retries: ${reason}`,
      );
      this.emitAck(saleAddress, kind, pubkey, false);
    } else {
      this.logger.warn(
        `publish kind ${kind} for ${groupId} failed (will retry): ${reason}`,
      );
    }
    throw new Error(reason);
  }

  /** Emit the single-source-of-truth `tgr.publish.ack` (§4 publish ACK seam). */
  private emitAck(
    saleAddress: string,
    kind: number,
    pubkey: string | undefined,
    ok: boolean,
    {
      blocked,
      roomCreatedAt,
      reseed,
    }: Pick<TgrPublishAckPayload, 'blocked' | 'roomCreatedAt' | 'reseed'> = {},
  ): void {
    const payload: TgrPublishAckPayload = { saleAddress, kind, ok };
    if (roomCreatedAt) payload.roomCreatedAt = roomCreatedAt;
    if (reseed) payload.reseed = true;
    if (pubkey) {
      payload.pubkey = pubkey;
    }
    if (blocked) {
      payload.blocked = blocked;
    }
    this.eventEmitter.emit(TGR_PUBLISH_ACK, payload);
  }

  /** Pause the queue for `relayHealthPauseSec`, then resume (best-effort). */
  private async pauseForOutage(): Promise<void> {
    try {
      const alreadyPaused = await this.queue.isPaused();
      if (!alreadyPaused) {
        await this.queue.pause();
        this.logger.warn(
          `relay outage: paused ${PUBLISH_NIP29_QUEUE} for ${this.config.relayHealthPauseSec}s`,
        );
      }
    } catch (e) {
      this.logger.warn(`failed to pause queue: ${(e as Error)?.message}`);
    }
    // Arm a single resume loop that retries until the relay is healthy again.
    // Fire and forget — Bull holds the (re-thrown) job until the queue resumes.
    this.armResume();
  }

  /** Arm the resume timer (at most one outstanding loop). */
  private armResume(): void {
    if (this.resumeTimer || this.stopped) {
      return;
    }
    const pauseMs = Math.max(1, this.config.relayHealthPauseSec) * 1000;
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = undefined;
      void this.tryResume();
    }, pauseMs);
    // Don't keep the event loop alive solely for the resume probe.
    this.resumeTimer.unref?.();
  }

  private async tryResume(): Promise<void> {
    if (this.stopped) {
      return;
    }
    try {
      if (this.relay.isHealthy()) {
        if (await this.queue.isPaused()) {
          await this.queue.resume();
          this.logger.log(`relay healthy: resumed ${PUBLISH_NIP29_QUEUE}`);
        }
      } else {
        // Still down — check again after another pause window.
        this.armResume();
      }
    } catch (e) {
      this.logger.warn(`failed to resume queue: ${(e as Error)?.message}`);
      this.armResume();
    }
  }

  onApplicationShutdown(): void {
    this.stopped = true;
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = undefined;
    }
  }

  /** True when this is the final Bull attempt (no further retry will happen). */
  private isLastAttempt(job: Job<PublishNip29Job>): boolean {
    const attempts = job.opts.attempts ?? this.config.publishMaxRetries + 1;
    return job.attemptsMade + 1 >= attempts;
  }
}
