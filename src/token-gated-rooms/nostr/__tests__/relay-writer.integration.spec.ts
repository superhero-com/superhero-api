import { EventEmitter2 } from '@nestjs/event-emitter';
import 'dotenv/config';
import {
  Relay,
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip19,
} from 'nostr-tools';
import WebSocket from 'ws';
import { waitForRelayState } from '@/test/harness/relay';
import { TGR_PUBLISH_ACK } from '../../events';
import { PublishNip29Processor } from '../../queues/publish-nip29.processor';
import { RelayWriterService } from '../relay-writer.service';
import { authenticateRelay } from '../relay-auth';
import { createGroup, editMetadata, putUser, removeUser } from '../nip29';

if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'undefined') {
  (globalThis as { WebSocket?: unknown }).WebSocket = WebSocket;
}

/**
 * Relay-write integration (Task 07). Runs against a local `groups_relay`
 * (Task 02 harness: `ws://localhost:8080`, relay-admin keypair from
 * `settings.test.yml`). The bot nsec under test MUST be the relay admin (D7) so
 * managed-group creation is allowed.
 *
 * Skipped automatically when `TG_RELAY_URL` is unset OR the relay is not
 * reachable, so unit-only CI stays green without the relay container.
 */

// Relay-admin nsec derived from settings.test.yml secret
// 6b911fd37cdf5c81d4c0adb1ab7fa822ed253ab0ad9aa18d77257c88b29b718e
// → pubkey 385c3a6ec0b9d57a4330dbd6284989be5bd00e41c535f9ca39b6ae7c521b81cd
const RELAY_ADMIN_NSEC =
  process.env.TG_BOT_NSEC ||
  'nsec1dwg3l5mumawgr4xq4kc6klagytkj2w4s4kd2rrthy47g3v5mwx8qwrh7sx';

const RELAY_URL = process.env.TG_RELAY_URL || 'ws://localhost:8080';

function makeConfig(url: string): any {
  return {
    nostrRelayUrl: url,
    nostrBotNsec: RELAY_ADMIN_NSEC,
    publishAckTimeoutMs: 5000,
    publishRatePerSec: 100,
    publishMaxRetries: 5,
    relayHealthPauseSec: 1,
  };
}

async function relayReachable(url: string): Promise<boolean> {
  try {
    const relay = await Relay.connect(url);
    relay.close();
    return true;
  } catch {
    return false;
  }
}

/** Read the relay-served `39000` group state (its `d` tag is the group id). */
async function read39000(url: string, groupId: string): Promise<boolean> {
  const decoded = nip19.decode(RELAY_ADMIN_NSEC);
  if (decoded.type !== 'nsec') throw new Error('Invalid test admin key');
  const relay = await Relay.connect(url);
  try {
    await authenticateRelay(
      relay,
      async (event) => finalizeEvent(event, decoded.data),
      5000,
    );
  } catch (error) {
    relay.close();
    throw error;
  }
  return await new Promise<boolean>((resolve) => {
    let found = false;
    const sub = relay.subscribe([{ kinds: [39000], '#d': [groupId] }], {
      onevent: () => {
        found = true;
      },
      oneose: () => {
        clearTimeout(timer);
        sub.close();
        relay.close();
        resolve(found);
      },
    });
    const timer = setTimeout(() => {
      try {
        sub.close();
        relay.close();
      } catch {
        // ignore
      }
      resolve(found);
    }, 4000);
  });
}

/** Publish a `9007` signed by another key, as a squatter would. */
async function publishForeignCreate(
  sk: Uint8Array,
  tags: string[][],
): Promise<void> {
  const relay = await Relay.connect(RELAY_URL);
  try {
    await authenticateRelay(
      relay,
      async (event) => finalizeEvent(event, sk),
      5000,
    );
    await relay.publish(
      finalizeEvent(
        {
          kind: 9007,
          created_at: Math.floor(Date.now() / 1000),
          tags,
          content: '',
        },
        sk,
      ),
    );
  } finally {
    relay.close();
  }
}

const uniqueGid = (): string =>
  `ct_TgrWriterIT_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const memberPk = (n = 0): string =>
  (n.toString(16).padStart(2, '0') + 'a'.repeat(62)).slice(0, 64);

async function processCreate(
  writer: RelayWriterService,
  groupId: string,
  isPrivate: boolean | null,
): Promise<number[]> {
  const events = new EventEmitter2();
  const ack = jest.fn();
  events.on(TGR_PUBLISH_ACK, ack);
  const processor = new PublishNip29Processor(
    writer,
    events,
    makeConfig(RELAY_URL),
    { isPaused: async () => true } as any,
    {
      load: async (saleAddress: string) => ({
        sale_address: saleAddress,
        nostr_room_state: 'pending',
        nostr_group_id: saleAddress,
        room_id: null,
        nostr_room_created_at: null,
        symbol: 'MY_SYMBOL',
        is_private: isPrivate,
        deleted: false,
      }),
    } as any,
  );
  const publish = jest.spyOn(writer, 'publish');
  try {
    const template = createGroup(groupId, { name: 'STALE', isPrivate: false });
    const attempts = 3;
    for (let attemptsMade = 0; ; attemptsMade++) {
      try {
        await processor.process({
          data: { groupId, template, meta: { saleAddress: groupId } },
          opts: { attempts },
          attemptsMade,
          discard: jest.fn(),
        } as any);
        break;
      } catch (error) {
        // Like Bull: the relay can serve the edited 39000 after its OK.
        if (attemptsMade + 1 >= attempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    if (isPrivate === null) {
      expect(ack).not.toHaveBeenCalled();
    } else {
      expect(ack).toHaveBeenCalledTimes(1);
      expect(ack).toHaveBeenCalledWith(
        expect.objectContaining({ saleAddress: groupId, kind: 9007, ok: true }),
      );
    }
    return publish.mock.calls.map(([event]) => event.kind);
  } finally {
    publish.mockRestore();
    processor.onApplicationShutdown();
  }
}

async function expectMetadata(
  writer: RelayWriterService,
  groupId: string,
  visibility: 'private' | 'public',
): Promise<void> {
  const tags = await waitForRelayState(
    () => writer.fetchGroupMetadata(groupId),
    (current) => current?.some(([key]) => key === visibility),
  );
  expect(tags).toEqual(
    expect.arrayContaining([
      ['d', groupId],
      ['name', 'MY_SYMBOL'],
      ['about', 'Token-gated chat on Superhero.'],
      [visibility],
      ['closed'],
    ]),
  );
  expect(tags).not.toContainEqual(['open']);
  expect(tags).not.toContainEqual([
    visibility === 'private' ? 'public' : 'private',
  ]);
}

describe('RelayWriterService (integration)', () => {
  let available = false;
  const writers: RelayWriterService[] = [];
  afterEach(() =>
    writers.splice(0).forEach((writer) => writer.onApplicationShutdown()),
  );
  const makeWriter = (url = RELAY_URL) => {
    const writer = new RelayWriterService(makeConfig(url), new EventEmitter2());
    writers.push(writer);
    return writer;
  };
  // onModuleInit connects in the background; the processor needs a healthy writer.
  const healthyWriter = async () => {
    const writer = makeWriter();
    await writer.onModuleInit();
    await waitForRelayState(async () => writer.isHealthy(), Boolean);
    return writer;
  };

  beforeAll(async () => {
    available = !!process.env.TG_RELAY_URL || (await relayReachable(RELAY_URL));
    if (!available) {
      console.warn(
        `[relay-writer.integration] skipping — no reachable relay at ${RELAY_URL}`,
      );
    }
  }, 30000);

  const itRelay = (name: string, fn: () => Promise<void>, timeout = 20000) =>
    it(
      name,
      async () => {
        if (!available) {
          return;
        }
        await fn();
      },
      timeout,
    );

  itRelay(
    'fresh public and private rooms serve closed 39000 metadata after a single 9007',
    async () => {
      const writer = await healthyWriter();
      for (const isPrivate of [false, true]) {
        const gid = uniqueGid();
        expect(await processCreate(writer, gid, isPrivate)).toEqual([9007]);
        await expectMetadata(writer, gid, isPrivate ? 'private' : 'public');
      }
    },
  );

  itRelay(
    'repairs public 39000 metadata on a verified duplicate and defers creates without visibility',
    async () => {
      const writer = await healthyWriter();
      const gid = uniqueGid();
      await processCreate(writer, gid, false);
      await expectMetadata(writer, gid, 'public');

      // Give the replacement 39000 a strictly newer Nostr timestamp.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const repair = await processCreate(writer, gid, true);
      expect(repair.filter((kind) => kind === 9002)).toEqual([9002]);
      await expectMetadata(writer, gid, 'private');
      expect(await processCreate(writer, gid, null)).toEqual([]);
      await expectMetadata(writer, gid, 'private');
    },
  );

  itRelay(
    'publishes 9007 + 9002 (closed) and the relay serves a 39000',
    async () => {
      const writer = makeWriter();
      await writer.onModuleInit();
      const gid = uniqueGid();

      const created = await writer.publish(createGroup(gid));
      expect(created.ok).toBe(true);

      const meta = await writer.publish(
        editMetadata(gid, {
          name: '$IT',
          about: 'integration room',
          isPrivate: false,
        }),
      );
      expect(meta.ok).toBe(true);

      // Relay generates the addressable 39000 state for the group.
      expect(
        await waitForRelayState(() => read39000(RELAY_URL, gid), Boolean),
      ).toBe(true);

      writer.onApplicationShutdown();
    },
  );

  itRelay(
    '9000 put-user adds to 39002, 9001 removes; fetchGroupMembers reflects both',
    async () => {
      const writer = makeWriter();
      await writer.onModuleInit();
      const gid = uniqueGid();
      const pk = memberPk(1);

      await writer.publish(createGroup(gid));
      await writer.publish(
        editMetadata(gid, { name: '$IT2', isPrivate: false }),
      );

      const add = await writer.publish(putUser(gid, pk));
      expect(add.ok).toBe(true);
      const afterAdd = await waitForRelayState(
        () => writer.fetchGroupMembers(gid),
        (members) => members.has(pk),
      );
      expect(afterAdd.has(pk)).toBe(true);

      const remove = await writer.publish(removeUser(gid, pk));
      expect(remove.ok).toBe(true);
      const afterRemove = await waitForRelayState(
        () => writer.fetchGroupMembers(gid),
        (members) => !members.has(pk),
      );
      expect(afterRemove.has(pk)).toBe(false);

      writer.onApplicationShutdown();
    },
  );

  itRelay(
    'duplicate 9007 for an existing group resolves (already-exists no-op)',
    async () => {
      const writer = makeWriter();
      await writer.onModuleInit();
      const gid = uniqueGid();

      const first = await writer.publish(createGroup(gid));
      expect(first.ok).toBe(true);

      // A second create either ok-acks or rejects with "Group already exists";
      // the writer surfaces the reason and the PROCESSOR treats it as success.
      const second = await writer.publish(createGroup(gid));
      if (!second.ok) {
        expect(second.reason.toLowerCase()).toContain('already exists');
      }

      // 39000 still served (group unchanged).
      expect(
        await waitForRelayState(() => read39000(RELAY_URL, gid), Boolean),
      ).toBe(true);

      writer.onApplicationShutdown();
    },
  );

  itRelay(
    'reads back our own 9007 for a public and a private group',
    async () => {
      const writer = makeWriter();
      await writer.onModuleInit();
      for (const isPrivate of [false, true]) {
        const gid = uniqueGid();
        const created = await writer.publish(
          createGroup(gid, { name: '$IT', about: 'creator read', isPrivate }),
        );
        expect(created.ok).toBe(true);
        await expect(writer.fetchGroupCreators(gid)).resolves.toEqual(
          new Set([writer.pubkey]),
        );
      }
    },
  );

  itRelay('a group another key created first reads as theirs', async () => {
    const writer = makeWriter();
    await writer.onModuleInit();
    const gid = uniqueGid();
    const squatter = generateSecretKey();
    await publishForeignCreate(squatter, [['h', gid]]);

    const ours = await writer.publish(createGroup(gid));
    expect(ours.ok).toBe(false);
    expect(ours.reason.toLowerCase()).toContain('already exists');
    await expect(writer.fetchGroupCreators(gid)).resolves.toEqual(
      new Set([getPublicKey(squatter)]),
    );
  });

  itRelay('ignores a 9007 the relay keyed to another group', async () => {
    const writer = makeWriter();
    await writer.onModuleInit();
    const gid = uniqueGid();
    const squatter = generateSecretKey();
    await publishForeignCreate(squatter, [
      ['h', uniqueGid()],
      ['h', gid],
    ]);

    const ours = await writer.publish(createGroup(gid));
    expect(ours.ok).toBe(true);
    await expect(writer.fetchGroupCreators(gid)).resolves.toEqual(
      new Set([writer.pubkey]),
    );
  });

  itRelay(
    'unreachable relay: publish reports failure and the writer is unhealthy (queue would pause)',
    async () => {
      // Point at a closed port — connect fails, publish must not hang forever.
      const writer = makeWriter('ws://127.0.0.1:1');
      // onModuleInit schedules a reconnect on failure instead of throwing.
      await writer.onModuleInit();
      expect(writer.isHealthy()).toBe(false);

      await expect(
        writer.publish(createGroup(uniqueGid())),
      ).rejects.toBeDefined();
      expect(writer.isHealthy()).toBe(false);

      writer.onApplicationShutdown();
    },
  );
});
