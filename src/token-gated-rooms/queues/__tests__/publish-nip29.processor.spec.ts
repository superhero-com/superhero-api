import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Job, Queue } from 'bull';
import {
  TGR_GROUP_MISSING,
  TGR_PUBLISH_ACK,
  type TgrGroupMissingPayload,
  type TgrPublishAckPayload,
} from '../../events';
import type { RelayWriter } from '../../nostr/relay-writer.contract';
import { PublishNip29Processor } from '../publish-nip29.processor';
import { TerminalPublishError } from '../publish-policy';
import type { PublishNip29Job } from '../publish-nip29.types';

const PK = 'a'.repeat(64);
const BOT = 'b'.repeat(64);
const OTHER = 'e'.repeat(64);
const GID = 'ct_Group1';

function makeConfig(overrides: Partial<Record<string, number>> = {}) {
  return {
    publishRatePerSec: 1000,
    publishAckTimeoutMs: 5000,
    publishMaxRetries: 5,
    relayHealthPauseSec: 5,
    ...overrides,
  } as any;
}

function makeQueue(): jest.Mocked<
  Pick<Queue, 'pause' | 'resume' | 'isPaused' | 'getJobCounts'>
> {
  return {
    pause: jest.fn().mockResolvedValue(undefined),
    resume: jest.fn().mockResolvedValue(undefined),
    isPaused: jest.fn().mockResolvedValue(false),
    getJobCounts: jest.fn().mockResolvedValue({
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
      delayed: 0,
    }),
  } as any;
}

function makeJob(
  data: PublishNip29Job,
  opts: { attempts?: number; attemptsMade?: number } = {},
): Job<PublishNip29Job> {
  return {
    data,
    opts: { attempts: opts.attempts ?? 6 },
    attemptsMade: opts.attemptsMade ?? 0,
    discard: jest.fn(),
  } as any;
}

function membershipJob(kind = 9000): PublishNip29Job {
  return {
    template: {
      kind,
      tags: [
        ['h', GID],
        ['p', PK],
      ],
      content: '',
    },
    groupId: GID,
    meta: { saleAddress: GID },
  };
}

function groupJob(): PublishNip29Job {
  return {
    template: { kind: 9007, tags: [['h', GID]], content: '' },
    groupId: GID,
    meta: { saleAddress: GID },
  };
}

describe('PublishNip29Processor', () => {
  let relay: jest.Mocked<
    Pick<RelayWriter, 'isHealthy' | 'publish' | 'fetchGroupCreators'>
  > & { pubkey: string };
  let emitter: EventEmitter2;
  let emitted: Array<{ name: string; payload: TgrPublishAckPayload }>;
  let groupMissing: TgrGroupMissingPayload[];
  let queue: ReturnType<typeof makeQueue>;
  let processor: PublishNip29Processor;

  function build(config = makeConfig()): void {
    processor = new PublishNip29Processor(
      relay as unknown as RelayWriter,
      emitter,
      config,
      queue as unknown as Queue<PublishNip29Job>,
    );
  }

  beforeEach(() => {
    relay = {
      pubkey: BOT,
      isHealthy: jest.fn().mockReturnValue(true),
      publish: jest.fn(),
      fetchGroupCreators: jest.fn().mockResolvedValue(new Set([BOT])),
    } as any;
    emitter = new EventEmitter2();
    emitted = [];
    groupMissing = [];
    emitter.on(TGR_PUBLISH_ACK, (payload: TgrPublishAckPayload) =>
      emitted.push({ name: TGR_PUBLISH_ACK, payload }),
    );
    emitter.on(TGR_GROUP_MISSING, (payload: TgrGroupMissingPayload) =>
      groupMissing.push(payload),
    );
    queue = makeQueue();
    build();
  });

  afterEach(() => {
    // Clear the outage resume-loop timer armed by the pause tests.
    processor.onApplicationShutdown();
  });

  describe('onApplicationBootstrap (clears a stale pause after restart)', () => {
    it('resumes the queue when it boots up paused', async () => {
      queue.isPaused.mockResolvedValue(true);
      await processor.onApplicationBootstrap();
      expect(queue.resume).toHaveBeenCalledTimes(1);
    });

    it('does nothing when the queue is not paused', async () => {
      queue.isPaused.mockResolvedValue(false);
      await processor.onApplicationBootstrap();
      expect(queue.resume).not.toHaveBeenCalled();
    });

    it('never throws if the resume check fails', async () => {
      queue.isPaused.mockRejectedValue(new Error('redis down'));
      await expect(processor.onApplicationBootstrap()).resolves.toBeUndefined();
    });
  });

  it('on relay ACK ok: resolves and emits tgr.publish.ack ok:true with pubkey', async () => {
    relay.publish.mockResolvedValue({ ok: true, id: 'evt1' });

    const res = await processor.process(makeJob(membershipJob()));

    expect(res).toEqual({ id: 'evt1' });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].payload).toEqual({
      saleAddress: GID,
      kind: 9000,
      ok: true,
      pubkey: PK,
    });
  });

  it('group-level publish: ack payload has no pubkey', async () => {
    relay.publish.mockResolvedValue({ ok: true, id: 'evt-g' });

    await processor.process(makeJob(groupJob()));

    expect(emitted[0].payload).toEqual({
      saleAddress: GID,
      kind: 9007,
      ok: true,
    });
    expect(emitted[0].payload.pubkey).toBeUndefined();
  });

  describe('"Group already exists" on a 9007', () => {
    const FINAL = { attempts: 6, attemptsMade: 5 };
    const ack = (extra: Partial<TgrPublishAckPayload> = {}) => ({
      saleAddress: GID,
      kind: 9007,
      ok: false,
      ...extra,
    });

    beforeEach(() => {
      relay.publish.mockResolvedValue({
        ok: false,
        id: 'evt2',
        reason: 'Group already exists',
        timedOut: false,
      });
    });

    it('our own stored 9007: resolves, ack ok:true', async () => {
      const res = await processor.process(makeJob(groupJob()));

      expect(relay.fetchGroupCreators).toHaveBeenCalledWith(GID);
      expect(res).toEqual({ id: 'evt2' });
      expect(emitted.map((e) => e.payload)).toEqual([ack({ ok: true })]);
    });

    it.each([
      ['another key', [OTHER]],
      ['another key next to ours', [BOT, OTHER]],
    ])(
      'created by %s: discards, throws TerminalPublishError, acks squatted',
      async (_label, creators) => {
        relay.fetchGroupCreators.mockResolvedValue(new Set(creators));
        const job = makeJob(groupJob());

        await expect(processor.process(job)).rejects.toBeInstanceOf(
          TerminalPublishError,
        );
        expect(job.discard).toHaveBeenCalledTimes(1);
        expect(emitted.map((e) => e.payload)).toEqual([
          ack({ blocked: 'squatted' }),
        ]);
        expect(queue.pause).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['no readable 9007', () => Promise.resolve(new Set<string>())],
      ['a failed creator read', () => Promise.reject(new Error('timed out'))],
    ])(
      '%s before the last attempt: retries without an ack',
      async (_l, read) => {
        relay.fetchGroupCreators.mockImplementation(read);
        const job = makeJob(groupJob());

        await expect(processor.process(job)).rejects.toThrow();
        expect(job.discard).not.toHaveBeenCalled();
        expect(emitted).toHaveLength(0);
      },
    );

    it('no readable 9007 after every retry: a plain failure, never blocked', async () => {
      relay.fetchGroupCreators.mockResolvedValue(new Set());

      await expect(
        processor.process(makeJob(groupJob(), FINAL)),
      ).rejects.toThrow('9007 is not readable');
      expect(emitted.map((e) => e.payload)).toEqual([ack()]);
    });

    it('a failed creator read after every retry: a plain failure, never blocked', async () => {
      relay.fetchGroupCreators.mockRejectedValue(new Error('timed out'));

      await expect(
        processor.process(makeJob(groupJob(), FINAL)),
      ).rejects.toThrow('group creator read failed: timed out');
      expect(emitted.map((e) => e.payload)).toEqual([ack()]);
    });
  });

  it('"already exists" on a non-create kind: ack ok:true without a creator read', async () => {
    relay.publish.mockResolvedValue({
      ok: false,
      id: 'evt2b',
      reason: 'duplicate: already have this event',
      timedOut: false,
    });

    const res = await processor.process(makeJob(membershipJob(9000)));

    expect(res).toEqual({ id: 'evt2b' });
    expect(relay.fetchGroupCreators).not.toHaveBeenCalled();
    expect(emitted[0].payload.ok).toBe(true);
  });

  it('terminal "Only relay admin…" reject: discards (no retry), throws TerminalPublishError, ack ok:false', async () => {
    relay.publish.mockResolvedValue({
      ok: false,
      id: 'evt3',
      reason:
        'Only relay admin can create a managed group from an unmanaged one',
      timedOut: false,
    });
    const job = makeJob(groupJob());

    await expect(processor.process(job)).rejects.toBeInstanceOf(
      TerminalPublishError,
    );
    expect(job.discard).toHaveBeenCalledTimes(1);
    expect(emitted.map((e) => e.payload)).toEqual([
      { saleAddress: GID, kind: 9007, ok: false },
    ]);
    expect(queue.pause).toHaveBeenCalledTimes(1);
  });

  it('terminal "…was deleted" reject: discards (no retry), throws TerminalPublishError, ack ok:false', async () => {
    relay.publish.mockResolvedValue({
      ok: false,
      id: 'evt3b',
      reason: 'Group existed before and was deleted',
      timedOut: false,
    });
    const job = makeJob(groupJob());

    await expect(processor.process(job)).rejects.toBeInstanceOf(
      TerminalPublishError,
    );
    expect(job.discard).toHaveBeenCalledTimes(1);
    expect(emitted.map((e) => e.payload)).toEqual([
      { saleAddress: GID, kind: 9007, ok: false, blocked: 'burned' },
    ]);
    expect(queue.pause).not.toHaveBeenCalled();
  });

  it('"Group not found" on a 9000 add: discards (no retry), emits TGR_GROUP_MISSING + ack ok:false', async () => {
    relay.publish.mockResolvedValue({
      ok: false,
      id: 'evt-gm',
      reason: 'error: [PutUser] Group not found',
      timedOut: false,
    });
    const job = makeJob(membershipJob(9000));

    await expect(processor.process(job)).rejects.toThrow(/group not found/i);

    // No retry-spam: the job is discarded so Bull won't re-attempt it.
    expect(job.discard).toHaveBeenCalledTimes(1);
    // The owner is asked to re-create the group...
    expect(groupMissing).toEqual([{ saleAddress: GID }]);
    // ...and the member is left pending (ack ok:false → membership stays pending_add).
    expect(emitted).toHaveLength(1);
    expect(emitted[0].payload).toEqual({
      saleAddress: GID,
      kind: 9000,
      ok: false,
      pubkey: PK,
    });
  });

  it('"Group not found" on a 9001 remove: absence already satisfied → ack ok:true, no re-create, no throw', async () => {
    relay.publish.mockResolvedValue({
      ok: false,
      id: 'evt-gm2',
      reason: 'error: [RemoveUser] Group not found',
      timedOut: false,
    });
    const job = makeJob(membershipJob(9001));

    const res = await processor.process(job);

    expect(res).toEqual({ id: 'evt-gm2' });
    expect(groupMissing).toHaveLength(0); // a remove needs no re-create
    expect(job.discard).not.toHaveBeenCalled();
    expect(emitted[0].payload.ok).toBe(true);
    expect(emitted[0].payload.kind).toBe(9001);
  });

  it('retryable reject on a NON-final attempt: throws, emits NO ack (wait for retry)', async () => {
    relay.publish.mockResolvedValue({
      ok: false,
      id: 'evt4',
      reason: 'connection reset',
      timedOut: false,
    });
    const job = makeJob(membershipJob(), { attempts: 6, attemptsMade: 0 });

    await expect(processor.process(job)).rejects.toThrow('connection reset');
    expect(job.discard).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
  });

  it('retryable reject on the FINAL attempt: throws and emits ack ok:false (exhausted)', async () => {
    relay.publish.mockResolvedValue({
      ok: false,
      id: 'evt5',
      reason: 'connection reset',
      timedOut: false,
    });

    await expect(
      processor.process(
        makeJob(membershipJob(), { attempts: 6, attemptsMade: 5 }),
      ),
    ).rejects.toThrow('connection reset');
    expect(emitted).toHaveLength(1);
    expect(emitted[0].payload).toEqual({
      saleAddress: GID,
      kind: 9000,
      ok: false,
      pubkey: PK,
    });
  });

  it('unhealthy relay: pauses the queue and throws WITHOUT publishing or acking', async () => {
    relay.isHealthy.mockReturnValue(false);
    const job = makeJob(membershipJob());

    await expect(processor.process(job)).rejects.toThrow(/unhealthy/);
    expect(relay.publish).not.toHaveBeenCalled();
    expect(queue.pause).toHaveBeenCalled();
    expect(job.discard).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
  });

  it('ACK timeout reject: pauses the queue, then retries (non-final → no ack)', async () => {
    relay.publish.mockResolvedValue({
      ok: false,
      id: 'evt6',
      reason: 'relay ACK timed out after 5000ms',
      timedOut: true,
    });
    const job = makeJob(membershipJob(), { attempts: 6, attemptsMade: 0 });

    await expect(processor.process(job)).rejects.toThrow(/timed out/);
    expect(queue.pause).toHaveBeenCalled();
    expect(job.discard).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
  });

  it('uses saleAddress from meta and falls back to groupId when meta omitted', async () => {
    relay.publish.mockResolvedValue({ ok: true, id: 'evt7' });
    const job = makeJob({
      template: {
        kind: 9001,
        tags: [
          ['h', GID],
          ['p', PK],
        ],
      },
      groupId: GID,
    });

    await processor.process(job);
    expect(emitted[0].payload.saleAddress).toBe(GID);
  });
});
