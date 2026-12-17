#!/usr/bin/env node
// A duplicate 9007 alone gives no proof of ownership. See docs/tgr-ownership-rollout.md.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Contract, Node, NodeInvocationError } from '@aeternity/aepp-sdk';
import pg from 'pg';
import WebSocket from 'ws';
import { Relay, useWebSocketImplementation } from 'nostr-tools/relay';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import roomMetadata from '../src/token-gated-rooms/nostr/room-metadata.cjs';
import { decodeBotNsec } from './tgr-bot-nsec.mjs';

const {
  metadataTags,
  roomVisibility,
  matchesRoomMetadata,
  reconcileRoomMetadata,
} = roomMetadata;

const READ_TIMEOUT_MS = 10_000;
const HEX64 = /^[0-9a-f]{64}$/;
// Same node and factory as src/configs/network.ts and BCL_FACTORY.
const NETWORKS = {
  ae_mainnet: {
    nodeUrl: 'https://mainnet.aeternity.io',
    factory: 'ct_25cqTw85wkF5cbcozmHHUCuybnfH9WaRZXSgEcNNXG9LsCJWTN',
  },
  ae_uat: {
    nodeUrl: 'https://testnet.aeternity.io',
    factory: 'ct_vLKrYRCthfViqUuWFKGYgz7kxhvrsdAoKhZPXqzxcaEFRkZy1',
  },
};

useWebSocketImplementation(
  class extends WebSocket {
    close(...args) {
      // On upgrade timeout nostr-tools detaches onerror before ws emits it.
      if (this.readyState === WebSocket.CONNECTING) {
        this.once('error', () => {});
      }
      super.close(...args);
    }
  },
);

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function database() {
  return new pg.Client({
    host: requireEnv('DB_HOST'),
    port: Number(process.env.DB_PORT ?? 5432),
    user: requireEnv('DB_USER'),
    password: process.env.DB_PASSWORD,
    database: requireEnv('DB_DATABASE'),
    connectionTimeoutMillis: READ_TIMEOUT_MS,
  });
}

async function verifyRelayAdmin(relayUrl, bot) {
  const httpUrl = relayUrl.replace(/^ws(s?):\/\//, 'http$1://');
  const res = await fetch(httpUrl, {
    headers: { Accept: 'application/nostr+json' },
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`NIP-11 fetch returned HTTP ${res.status}`);
  const pubkey = String((await res.json())?.pubkey ?? '').toLowerCase();
  if (!HEX64.test(pubkey)) {
    throw new Error('NIP-11 serves no relay admin pubkey');
  }
  if (pubkey !== bot) {
    throw new Error(
      `inconclusive audit: bot key ${bot} is not the relay admin ${pubkey}`,
    );
  }
  return pubkey;
}

async function connectRelay(relayUrl, sk, timeoutMs) {
  const relay = new Relay(relayUrl);
  // nostr-tools logs notices to stdout by default, corrupting JSONL.
  relay.onnotice = (message) => console.error('NOTICE', message);
  try {
    await relay.connect({ timeout: timeoutMs });
    const deadline = Date.now() + timeoutMs;
    while (relay.connected && Date.now() < deadline) {
      relay.publishTimeout = Math.max(1, deadline - Date.now());
      try {
        await relay.auth(async (event) => finalizeEvent(event, sk));
        relay.publishTimeout = timeoutMs;
        return relay;
      } catch (error) {
        if (!String(error?.message).includes('no challenge')) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    throw new Error('relay authentication timed out or disconnected');
  } catch (error) {
    relay.close();
    throw error;
  }
}

function readEvents(relay, filters, label, timeoutMs, onevent) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let sub;
    const finish = (error, closed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
      if (!closed) sub?.close();
    };
    const timer = setTimeout(() => {
      finish(new Error(`${label} timed out`));
      relay.close();
    }, timeoutMs);
    sub = relay.subscribe(filters, {
      // Reject before nostr-tools synthesizes a successful EOSE.
      eoseTimeout: timeoutMs + 1000,
      onevent,
      oneose: () => finish(),
      oninvalidevent: () => finish(new Error(`invalid ${label} response`)),
      onclose: (reason) =>
        finish(new Error(`${label} closed: ${reason}`), true),
    });
  });
}

async function fetchGroupCreators(relay, groupId, admin, timeoutMs) {
  const creators = new Set();
  // The relay returns only the newest `max_limit` events per filter, so decoy
  // 9007s that also tag this id could push the admin's out of the first one.
  // No `limit` on either: the relay applies the smallest one to every filter.
  const filter = { kinds: [9007], '#h': [groupId] };
  await readEvents(
    relay,
    [filter, { ...filter, authors: [admin] }],
    `9007 read for ${groupId}`,
    timeoutMs,
    (event) => {
      // `#h` matches any h tag; the relay keys the 9007 by its first one.
      const h = event.tags.find((tag) => tag[0] === 'h');
      if (h?.[1] === groupId) creators.add(event.pubkey);
    },
  );
  return creators;
}

// Match the relay writer's ordering for replaceable events.
async function fetchGroupMetadata(relay, groupId, admin, timeoutMs) {
  let latest;
  await readEvents(
    relay,
    [{ kinds: [39000], authors: [admin], '#d': [groupId] }],
    `39000 read for ${groupId}`,
    timeoutMs,
    (event) => {
      if (
        event.pubkey !== admin ||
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

// Same rules as RoomStateService.readAndUpsertRoomState: a sale the factory
// has no community for is a public [TG] room.
export function communityPrivacyReader({ factory, managementAt, verifySale }) {
  return async (saleAddress, knownCommunity = false) => {
    let management;
    try {
      ({ decodedResult: management } =
        await factory.get_community_management(saleAddress));
    } catch (error) {
      if (
        error instanceof NodeInvocationError &&
        error.message === 'Invocation failed: "Maps: Key does not exist"'
      ) {
        if (knownCommunity) {
          throw new Error(
            `factory has no community for tracked room ${saleAddress}`,
          );
        }
        if (!(await verifySale(saleAddress))) {
          throw new Error(
            `sale ${saleAddress} could not be verified on the configured network`,
          );
        }
        return false;
      } else {
        throw error;
      }
    }
    if (!management) {
      throw new Error(`missing community management for ${saleAddress}`);
    }
    const { decodedResult: state } = await (
      await managementAt(management)
    ).get_state();
    if (typeof state?.is_private !== 'boolean') {
      throw new Error(`missing community privacy for ${saleAddress}`);
    }
    return state.is_private;
  };
}

export async function chainPrivacyReader(networkId) {
  const network = NETWORKS[networkId];
  if (!network) throw new Error(`unknown AE_NETWORK_ID ${networkId}`);
  const onNode = new Node(network.nodeUrl);
  // As src/configs/nodes.ts: a gzipped reply cut off midway hangs forever.
  onNode.pipeline.addPolicy({
    name: 'plain-replies',
    sendRequest(request, next) {
      request.headers.set('Accept-Encoding', 'identity');
      return next(request);
    },
  });
  const aci = async (name) =>
    JSON.parse(
      await readFile(
        new URL(
          `../src/plugins/bcl/contract/aci/${name}.aci.json`,
          import.meta.url,
        ),
        'utf8',
      ),
    );
  const [factoryAci, managementAci] = await Promise.all([
    aci('CommunityFactory'),
    aci('CommunityManagement'),
  ]);
  return communityPrivacyReader({
    factory: await withTimeout(
      Contract.initialize({
        onNode,
        aci: factoryAci,
        address: network.factory,
      }),
      READ_TIMEOUT_MS,
      'factory initialization',
    ),
    managementAt: (address) =>
      Contract.initialize({ onNode, aci: managementAci, address }),
    verifySale: async (address) => {
      const sale = await onNode.getContract(address);
      return sale.id === address && sale.active;
    },
  });
}

async function withTimeout(promise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function loadRooms(
  db,
  {
    all = false,
    confirmationsOnly = false,
    priorSaleAddresses = [],
    repairOnly = false,
  } = {},
) {
  try {
    await db.connect();
    const { rows } = await db.query(
      `WITH rooms AS (
         SELECT t.sale_address, COALESCE(t.nostr_group_id, t.sale_address) AS group_id,
                t.nostr_room_state AS state, t.room_id, t.has_nostr_room,
                t.nostr_room_created_at, t.market_cap, t.holders_count,
                COALESCE(c.deleted, false) AS community_deleted,
                COALESCE(c.is_community, false) AS is_community,
                (t.nostr_room_state = 'created' OR t.room_id IS NOT NULL
                 OR t.has_nostr_room OR t.nostr_room_created_at IS NOT NULL)
                  AS previously_confirmed
         FROM token t
         LEFT JOIN community_room c ON c.sale_address = t.sale_address
         WHERE t.sale_address IS NOT NULL
       )
       SELECT sale_address, group_id, state, room_id, has_nostr_room,
              nostr_room_created_at, community_deleted, is_community, previously_confirmed
       FROM rooms
       WHERE sale_address = ANY($2::varchar[]) OR (NOT $4 AND (
         previously_confirmed OR (NOT $3 AND NOT community_deleted AND state <> 'deleted' AND (
           state <> 'none' OR ($1 AND market_cap > 0 AND holders_count >= 2)
         ))
       ))
       ORDER BY sale_address`,
      [all, priorSaleAddresses, confirmationsOnly, repairOnly],
    );
    return rows;
  } finally {
    await db.end();
  }
}

export function capturePriorConfirmations(db) {
  return loadRooms(db, { confirmationsOnly: true });
}

function priorGroupIds(rooms) {
  if (!Array.isArray(rooms)) throw new Error('invalid prior confirmations');
  const groups = new Map();
  const groupIds = new Set();
  for (const room of rooms) {
    if (
      room?.previously_confirmed !== true ||
      typeof room.sale_address !== 'string' ||
      !room.sale_address ||
      typeof room.group_id !== 'string' ||
      !room.group_id ||
      groups.has(room.sale_address) ||
      groupIds.has(room.group_id)
    ) {
      throw new Error('invalid or duplicate row in prior confirmations');
    }
    if (room.room_id != null && room.room_id !== room.group_id) {
      throw new Error(
        `prior confirmation ${room.sale_address} has conflicting room_id ${room.room_id} and group_id ${room.group_id}`,
      );
    }
    groups.set(room.sale_address, room.group_id);
    groupIds.add(room.group_id);
  }
  return groups;
}

function creatorStatus(creators, admin) {
  if (creators.size === 0) return 'no_evidence';
  if (creators.size > 1) return 'multiple';
  return creators.has(admin) ? 'ours' : 'foreign';
}

export async function census({
  db,
  relayUrl,
  sk,
  all = false,
  full = false,
  priorConfirmations = [],
  chainPrivacy,
  timeoutMs = READ_TIMEOUT_MS,
  repair = false,
}) {
  const priorGroups = priorGroupIds(priorConfirmations);
  if (repair && !priorGroups.size) {
    throw new Error(
      'visibility repair requires an audited confirmation manifest',
    );
  }
  const bot = getPublicKey(sk);
  const admin = await verifyRelayAdmin(relayUrl, bot);
  const rooms = await loadRooms(db, {
    all,
    priorSaleAddresses: [...priorGroups.keys()],
    repairOnly: repair,
  });
  const currentGroups = new Map(rooms.map((r) => [r.sale_address, r.group_id]));
  for (const [saleAddress, groupId] of priorGroups) {
    if (currentGroups.get(saleAddress) !== groupId) {
      throw new Error(
        `missing or changed room for prior confirmation ${saleAddress}`,
      );
    }
  }
  let relay;
  async function connect() {
    if (relay) await verifyRelayAdmin(relayUrl, bot);
    relay = await connectRelay(relayUrl, sk, timeoutMs);
  }

  async function read(fetch, groupId) {
    if (!relay?.connected) await connect();
    try {
      return await fetch(relay, groupId, admin, timeoutMs);
    } catch (error) {
      if (relay.connected) throw error;
      await connect();
      return fetch(relay, groupId, admin, timeoutMs);
    }
  }

  async function readChainPrivacy(room) {
    const chain = await withTimeout(
      chainPrivacy(room.sale_address, room.is_community),
      timeoutMs,
      `chain privacy read for ${room.sale_address}`,
    );
    if (typeof chain !== 'boolean') {
      throw new Error(`missing community privacy for ${room.sale_address}`);
    }
    return chain;
  }

  try {
    const counts = {
      rooms: rooms.length,
      checked: 0,
      ours: 0,
      not_ours: 0,
      blocked: 0,
      no_group: 0,
      unreadable: 0,
      inconclusive: 0,
      privacy_mismatch: 0,
      historical_targets: 0,
      historical_unresolved: 0,
      repaired: 0,
    };
    const confirmedWithout9007 = { rooms: 0, missing: 0 };
    const creatorKeys = new Map();
    let outage;
    for (const current of rooms) {
      const confirmed =
        current.previously_confirmed || priorGroups.has(current.sale_address);
      const room = { ...current, previously_confirmed: confirmed };
      const blocked = room.state === 'blocked';
      const deleted = room.community_deleted || room.state === 'deleted';
      if (confirmed) counts.historical_targets += 1;
      let creators;
      let chain = null;
      let tags = null;
      let repairStatus;
      try {
        if (outage) throw outage;
        if (room.room_id != null && room.room_id !== room.group_id) {
          throw new Error(
            `room_id conflicts with group_id for ${room.sale_address}`,
          );
        }
        creators = await read(fetchGroupCreators, room.group_id);
        if (confirmed && creatorStatus(creators, admin) === 'ours') {
          const readMetadata = async () => {
            tags = await read(fetchGroupMetadata, room.group_id);
            return tags;
          };
          if (deleted) {
            await readMetadata();
          } else {
            chain = await readChainPrivacy(room);
            const desired = { isPrivate: chain };
            if (repair && !blocked) {
              repairStatus = await reconcileRoomMetadata({
                read: readMetadata,
                load: () => desired,
                edit: async () => {
                  await verifyRelayAdmin(relayUrl, bot);
                  if (
                    creatorStatus(
                      await read(fetchGroupCreators, room.group_id),
                      admin,
                    ) !== 'ours'
                  ) {
                    throw new Error(`ownership changed for ${room.group_id}`);
                  }
                  const event = finalizeEvent(
                    {
                      kind: 9002,
                      tags: metadataTags(room.group_id, desired),
                      content: '',
                      created_at: Math.floor(Date.now() / 1000),
                    },
                    sk,
                  );
                  await withTimeout(
                    relay.publish(event),
                    timeoutMs,
                    `9002 ACK for ${room.group_id}`,
                  );
                },
              });
              if (repairStatus === 'updated') counts.repaired += 1;
            } else {
              await readMetadata();
            }
          }
        }
      } catch (error) {
        counts.unreadable += 1;
        if (confirmed) counts.historical_unresolved += 1;
        console.log(
          JSON.stringify({
            ...room,
            status: 'read_failed',
            creators: creators ? [...creators] : null,
            ours: creators ? creatorStatus(creators, admin) === 'ours' : null,
            chain_private: chain,
            relay_private: roomVisibility(tags),
            ...(repair && { repair: 'unresolved' }),
            error: String(error?.message ?? error),
          }),
        );
        // Avoid spending a full connect timeout per remaining row during an outage.
        if (!relay?.connected) outage ??= error;
        continue;
      }
      counts.checked += 1;
      for (const key of creators) {
        creatorKeys.set(key, (creatorKeys.get(key) ?? 0) + 1);
      }
      const privacyMismatch =
        chain !== null && !matchesRoomMetadata(tags, { isPrivate: chain });
      if (privacyMismatch) counts.privacy_mismatch += 1;
      if (confirmed) {
        confirmedWithout9007.rooms += 1;
        if (creators.size === 0) confirmedWithout9007.missing += 1;
      }
      const status = creatorStatus(creators, admin);
      const ours = status === 'ours';
      const historicalUnresolved =
        confirmed && (!ours || privacyMismatch || (deleted && !!tags));
      if (historicalUnresolved) counts.historical_unresolved += 1;
      if (status === 'multiple' || (confirmed && status === 'no_evidence')) {
        counts.inconclusive += 1;
      }
      if (ours && !blocked) {
        counts.ours += 1;
        if (!full && !confirmed) continue;
      } else if (creators.size === 0 && !confirmed && !blocked) {
        counts.no_group += 1;
        if (!full) continue;
      } else {
        counts[blocked ? 'blocked' : 'not_ours'] += 1;
      }
      console.log(
        JSON.stringify({
          ...room,
          status,
          creators: [...creators],
          ours,
          chain_private: chain,
          relay_private: roomVisibility(tags),
          privacy_mismatch: privacyMismatch,
          historical_unresolved: historicalUnresolved,
          ...(repair && {
            repair:
              repairStatus ??
              (historicalUnresolved ? 'unresolved' : 'unchanged'),
          }),
        }),
      );
    }

    console.error(JSON.stringify({ admin, bot, ...counts }));
    console.error(
      `previously confirmed rooms with no readable 9007: ${confirmedWithout9007.missing} of ${confirmedWithout9007.rooms}`,
    );
    const byCount = [...creatorKeys].sort((a, b) => b[1] - a[1]);
    for (const [key, n] of byCount.slice(0, 20)) {
      console.error(
        `creator ${key}${key === admin ? ' (relay admin)' : ''}: ${n}`,
      );
    }
    return counts.checked === counts.rooms &&
      !counts.inconclusive &&
      !counts.historical_unresolved
      ? 0
      : 1;
  } finally {
    relay?.close();
  }
}

if (
  import.meta.main ??
  (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
) {
  try {
    const repair = process.argv.includes('--repair-visibility');
    if (process.argv.includes('--capture-confirmations')) {
      if (repair) throw new Error('choose capture or visibility repair');
      const rooms = await capturePriorConfirmations(database());
      console.log(JSON.stringify(rooms, null, 2));
      console.error(`captured ${rooms.length} previously confirmed rooms`);
    } else {
      const priorIndex = process.argv.indexOf('--prior-confirmations');
      const priorPath =
        priorIndex === -1 ? undefined : process.argv[priorIndex + 1];
      if (priorIndex !== -1 && (!priorPath || priorPath.startsWith('--'))) {
        throw new Error('--prior-confirmations requires a file path');
      }
      if (repair && !priorPath) {
        throw new Error('--repair-visibility requires --prior-confirmations');
      }
      process.exitCode = await census({
        db: database(),
        relayUrl: requireEnv('TG_RELAY_URL'),
        sk: decodeBotNsec(requireEnv('TG_BOT_NSEC')),
        all: process.argv.includes('--all'),
        full: process.argv.includes('--full'),
        repair,
        chainPrivacy: await chainPrivacyReader(requireEnv('AE_NETWORK_ID')),
        priorConfirmations: priorPath
          ? JSON.parse(await readFile(priorPath, 'utf8'))
          : [],
      });
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
