import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Job, Queue } from 'bull';
import {
  TGR_GROUP_MISSING,
  TGR_PUBLISH_ACK,
  type TgrGroupMissingPayload,
  type TgrPublishAckPayload,
} from '../../events';
import { createGroup, editMetadata, ROOM_ABOUT } from '../../nostr/nip29';
import type { RelayWriter } from '../../nostr/relay-writer.contract';
import { PublishNip29Processor } from '../publish-nip29.processor';
import { TerminalPublishError } from '../publish-policy';
import type { PublishNip29Job } from '../publish-nip29.types';

const PK = 'a'.repeat(64);
const BOT = 'b'.repeat(64);
const OTHER = 'e'.repeat(64);
const GID = 'ct_Group1';
const metadata = (isPrivate = false) => [
  ['d', GID],
  ['name', 'TG'],
  ['about', ROOM_ABOUT],
  [isPrivate ? 'private' : 'public'],
  ['closed'],
];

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
    Pick<
      RelayWriter,
      'isHealthy' | 'publish' | 'fetchGroupCreators' | 'fetchGroupMetadata'
    >
  > & { pubkey: string };
  let emitter: EventEmitter2;
  let emitted: Array<{ name: string; payload: TgrPublishAckPayload }>;
  let groupMissing: TgrGroupMissingPayload[];
  let queue: ReturnType<typeof makeQueue>;
  let processor: PublishNip29Processor;
  const current = (nostr_room_state = 'created') => ({
    sale_address: GID,
    nostr_room_state,
    nostr_group_id: GID,
    room_id: nostr_room_state === 'created' ? GID : null,
    deleted: false,
    policy_verified: true,
    symbol: 'TG',
    is_private: false,
  });
  const load = jest.fn();

  function build(config = makeConfig()): void {
    processor = new PublishNip29Processor(
      relay as unknown as RelayWriter,
      emitter,
      config,
      queue as unknown as Queue<PublishNip29Job>,
      { load } as any,
    );
  }

  beforeEach(() => {
    relay = {
      pubkey: BOT,
      isHealthy: jest.fn().mockReturnValue(true),
      publish: jest.fn(),
      fetchGroupMetadata: jest.fn().mockResolvedValue(metadata()),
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
    load.mockReset().mockResolvedValue(current());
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

  describe('authorization at delivery', () => {
    it.each([9000, 9001, 9002, 9006, 9007, 9008, 9999])(
      'suppresses %i after blocking without a success ACK',
      async (kind) => {
        load.mockResolvedValue({
          ...current('blocked'),
          deleted: kind === 9008,
        });
        await processor.process(makeJob(membershipJob(kind)));
        expect(relay.publish).not.toHaveBeenCalled();
        expect(emitted).toEqual([]);
      },
    );

    it.each(['pending', 'failed', 'deleted', 'none'])(
      'suppresses stale membership and metadata for %s rooms',
      async (state) => {
        load.mockResolvedValue(current(state));
        for (const kind of [9000, 9001, 9002, 9006, 9008]) {
          await processor.process(makeJob(membershipJob(kind)));
        }
        expect(relay.publish).not.toHaveBeenCalled();
        expect(emitted).toEqual([]);
      },
    );

    it('checks the database after waiting for a rate slot and retries database outages', async () => {
      const take = jest.spyOn((processor as any).bucket, 'take');
      load.mockRejectedValueOnce(new Error('database unavailable'));
      const job = makeJob(membershipJob());
      await expect(processor.process(job)).rejects.toThrow(
        'database unavailable',
      );
      expect(take.mock.invocationCallOrder[0]).toBeLessThan(
        load.mock.invocationCallOrder[0],
      );
      expect(job.discard).not.toHaveBeenCalled();
      expect(relay.publish).not.toHaveBeenCalled();
      expect(emitted).toEqual([]);
    });

    it('rejects a stale create, absent token, wrong group, conflicting h tags and unknown kind', async () => {
      await processor.process(makeJob(groupJob()));
      load
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ ...current(), nostr_group_id: 'ct_other' });
      await processor.process(makeJob(membershipJob()));
      await processor.process(makeJob(membershipJob()));
      const wrong = membershipJob();
      wrong.template.tags.unshift(['h', 'ct_wrong']);
      await processor.process(makeJob(wrong));
      wrong.template.tags.pop();
      wrong.template.tags.pop();
      wrong.template.tags.push(['p', PK]);
      await processor.process(makeJob(wrong));
      await processor.process(makeJob(membershipJob(9999)));
      expect(relay.publish).not.toHaveBeenCalled();
      expect(emitted).toEqual([]);
    });

    it('allows a legacy room with a durable ID and carries the creation time to the ACK', async () => {
      const created = new Date();
      load.mockResolvedValue({
        ...current('none'),
        room_id: GID,
        nostr_room_created_at: created,
      });
      relay.publish.mockResolvedValue({ ok: true, id: 'member' });
      await processor.process(makeJob(membershipJob()));
      expect(emitted[0].payload.roomCreatedAt).toEqual(created);
    });

    it('revalidates queued membership grants and moderator changes before publishing', async () => {
      const grant = membershipJob();
      const promote = membershipJob(9006);
      promote.template.tags[1].push('admin');
      const demote = membershipJob(9006);
      demote.template.tags[1].push('member');
      load.mockResolvedValue(undefined);

      await processor.process(makeJob(grant));
      await processor.process(makeJob(promote));
      await processor.process(makeJob(demote));

      const changes = load.mock.calls.map(
        ([, options]) => options.memberChange,
      );
      expect(changes).toEqual([
        { action: 'grant', role: 'member', pubkey: PK },
        { action: 'grant', role: 'admin', pubkey: PK },
        { action: 'demote', role: 'admin', pubkey: PK },
      ]);
      expect(relay.publish).not.toHaveBeenCalled();
      expect(emitted).toEqual([]);
    });

    it('protects configured admins and the bot from stale removals and demotions', async () => {
      build({ ...makeConfig(), nostrRoomAdmins: [PK] });
      relay.publish.mockResolvedValue({ ok: true, id: 'evt' });
      for (const key of [PK, BOT]) {
        for (const kind of [9001, 9006]) {
          const job = membershipJob(kind);
          job.template.tags[1] = ['p', key, 'member'];
          await processor.process(makeJob(job));
        }
      }
      expect(relay.publish).not.toHaveBeenCalled();
      expect(emitted).toEqual([]);

      const promote = membershipJob(9006);
      promote.template.tags[1] = ['p', PK, 'admin'];
      await processor.process(makeJob(promote));
      expect(load).toHaveBeenLastCalledWith(
        GID,
        expect.objectContaining({ memberChange: undefined }),
      );
      for (const kind of [9001, 9006]) {
        const job = membershipJob(kind);
        job.template.tags[1] = ['p', OTHER, 'member'];
        await processor.process(makeJob(job));
      }
      expect(
        relay.publish.mock.calls.map(([t]) => [t.kind, t.tags[1]]),
      ).toEqual([
        [9006, ['p', PK, 'admin']],
        [9001, ['p', OTHER, 'member']],
        [9006, ['p', OTHER, 'member']],
      ]);
    });

    it('only allows 9008 after explicit deletion of a confirmed room', async () => {
      const job = groupJob();
      job.template.kind = 9008;
      await processor.process(makeJob(job));
      load.mockResolvedValue({ ...current('pending'), deleted: true });
      await processor.process(makeJob(job));
      await processor.process(makeJob(groupJob()));
      load.mockResolvedValue({ ...current(), deleted: true });
      await processor.process(makeJob(membershipJob()));
      relay.publish.mockResolvedValue({
        ok: false,
        id: 'gone',
        reason: 'Group not found',
      });
      await processor.process(makeJob(job));
      expect(relay.publish).toHaveBeenCalledTimes(1);
      expect(groupMissing).toEqual([]);
      expect(emitted[0].payload).toMatchObject({ ok: true, kind: 9008 });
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

  it.each([true, false])(
    'uses one 9007 with current visibility %s on fresh creation',
    async (isPrivate) => {
      load.mockResolvedValue({ ...current('pending'), is_private: isPrivate });
      relay.publish.mockResolvedValue({ ok: true, id: 'fresh' });
      await processor.process(
        makeJob({
          ...groupJob(),
          template: createGroup(GID, { name: 'stale', isPrivate: !isPrivate }),
        }),
      );
      expect(relay.publish).toHaveBeenCalledTimes(1);
      expect(relay.publish).toHaveBeenCalledWith(
        createGroup(GID, { name: 'TG', about: ROOM_ABOUT, isPrivate }),
      );
      expect(relay.fetchGroupMetadata).not.toHaveBeenCalled();
    },
  );

  it('defers a queued create when indexed visibility is missing', async () => {
    load.mockResolvedValue({ ...current('pending'), is_private: null });
    await processor.process(
      makeJob({
        ...groupJob(),
        template: createGroup(GID, { isPrivate: false }),
      }),
    );
    expect(relay.publish).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });

  it.each([true, null])(
    'does not let a stale queued public edit override visibility %s',
    async (isPrivate) => {
      load.mockResolvedValue({ ...current(), is_private: isPrivate });
      relay.publish.mockResolvedValue({ ok: true, id: 'edited' });
      await processor.process(
        makeJob({
          ...groupJob(),
          template: editMetadata(GID, { name: 'old', isPrivate: false }),
        }),
      );
      expect(relay.publish).toHaveBeenCalledWith(
        editMetadata(GID, { name: 'TG', about: ROOM_ABOUT, isPrivate }),
      );
      expect(relay.publish.mock.calls[0][0].tags).not.toContainEqual([
        'public',
      ]);
    },
  );

  it('group-level publish: ack payload has no pubkey', async () => {
    load.mockResolvedValue(current('pending'));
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
      load.mockResolvedValue(current('pending'));
      relay.publish.mockResolvedValue({
        ok: false,
        id: 'evt2',
        reason: 'Group already exists',
        timedOut: false,
      });
    });

    it('our own stored 9007: resolves, ack ok:true', async () => {
      const data = groupJob();
      data.meta.reseed = true;
      const res = await processor.process(makeJob(data));

      expect(relay.fetchGroupCreators).toHaveBeenCalledWith(GID);
      expect(relay.publish).toHaveBeenCalledTimes(1);
      expect(res).toEqual({ id: 'evt2' });
      expect(emitted.map((e) => e.payload)).toEqual([
        ack({ ok: true, reseed: true }),
      ]);
    });

    it('uses a second rate slot to repair a verified public group before the create ACK', async () => {
      const take = jest.spyOn((processor as any).bucket, 'take');
      load.mockResolvedValue({ ...current('pending'), is_private: true });
      relay.fetchGroupMetadata
        .mockResolvedValueOnce(metadata())
        .mockResolvedValueOnce(metadata(true));
      relay.publish.mockImplementation(async (template) =>
        template.kind === 9007
          ? { ok: false, id: 'create', reason: 'Group already exists' }
          : { ok: true, id: 'edit' },
      );
      await processor.process(makeJob(groupJob()));
      expect(take).toHaveBeenCalledTimes(2);
      expect(relay.publish.mock.calls[1][0]).toEqual(
        editMetadata(GID, { name: 'TG', about: ROOM_ABOUT, isPrivate: true }),
      );
      expect(emitted.map((e) => e.payload)).toEqual([ack({ ok: true })]);
    });

    it('preserves existing private visibility when indexed visibility is lost during recovery', async () => {
      load
        .mockResolvedValueOnce(current('pending'))
        .mockResolvedValue({ ...current('pending'), is_private: null });
      relay.fetchGroupMetadata.mockResolvedValue(metadata(true));
      await processor.process(makeJob(groupJob()));
      expect(relay.publish).toHaveBeenCalledTimes(1);
      expect(emitted[0].payload.ok).toBe(true);
    });

    it('does not write metadata if the room was blocked while waiting for the edit slot', async () => {
      load
        .mockResolvedValueOnce(current('pending'))
        .mockResolvedValueOnce(current('pending'))
        .mockResolvedValue(current('blocked'));
      relay.fetchGroupMetadata.mockResolvedValue([['open']]);
      await processor.process(makeJob(groupJob()));
      expect(relay.publish).toHaveBeenCalledTimes(1);
      expect(emitted).toEqual([]);
    });

    it.each([true, false])(
      'withholds confirmation if the edit fails or is not served (edit accepted %s)',
      async (ok) => {
        relay.fetchGroupMetadata.mockResolvedValue([['private'], ['open']]);
        relay.publish.mockImplementation(async (template) =>
          template.kind === 9007
            ? { ok: false, id: 'create', reason: 'Group already exists' }
            : { ok, id: 'edit', reason: 'edit failed' },
        );
        await expect(
          processor.process(makeJob(groupJob(), FINAL)),
        ).rejects.toThrow('metadata reconciliation failed');
        expect(emitted.map((e) => e.payload)).toEqual([ack()]);
      },
    );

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
        expect(relay.publish).toHaveBeenCalledTimes(1);
        expect(relay.fetchGroupMetadata).not.toHaveBeenCalled();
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
    load.mockResolvedValue(current('pending'));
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
    load.mockResolvedValue(current('pending'));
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

  it('"Group not found" on a 9001 remove: invalidates the room and acknowledges absence', async () => {
    relay.publish.mockResolvedValue({
      ok: false,
      id: 'evt-gm2',
      reason: 'error: [RemoveUser] Group not found',
      timedOut: false,
    });
    const job = makeJob(membershipJob(9001));

    const res = await processor.process(job);

    expect(res).toEqual({ id: 'evt-gm2' });
    expect(groupMissing).toEqual([{ saleAddress: GID }]);
    expect(job.discard).not.toHaveBeenCalled();
    expect(emitted[0].payload.ok).toBe(true);
    expect(emitted[0].payload.kind).toBe(9001);
  });

  it('retries if invalidation fails before settling a missing-group response', async () => {
    relay.publish.mockResolvedValue({
      ok: false,
      id: 'missing',
      reason: 'Group not found',
    });
    emitter.on(TGR_GROUP_MISSING, async () => {
      throw new Error('DB unavailable');
    });
    const job = makeJob(membershipJob());
    await expect(processor.process(job)).rejects.toThrow('DB unavailable');
    expect(job.discard).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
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
