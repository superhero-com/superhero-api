#!/usr/bin/env node
// A duplicate 9007 alone gives no proof of ownership. See docs/tgr-ownership-rollout.md.
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import WebSocket from 'ws';
import { Relay, useWebSocketImplementation } from 'nostr-tools/relay';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { decodeBotNsec } from './tgr-bot-nsec.mjs';

const READ_TIMEOUT_MS = 10_000;
const HEX64 = /^[0-9a-f]{64}$/;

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

function fetchGroupCreators(relay, groupId, admin, timeoutMs) {
  return new Promise((resolve, reject) => {
    const creators = new Set();
    let settled = false;
    let sub;
    const finish = (error, closed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(creators);
      if (!closed) sub?.close();
    };
    const timer = setTimeout(() => {
      finish(new Error(`9007 read for ${groupId} timed out`));
      relay.close();
    }, timeoutMs);
    // The relay returns only the newest `max_limit` events per filter, so decoy
    // 9007s that also tag this id could push the admin's out of the first one.
    // No `limit` on either: the relay applies the smallest one to every filter.
    const filter = { kinds: [9007], '#h': [groupId] };
    sub = relay.subscribe([filter, { ...filter, authors: [admin] }], {
      // Reject before nostr-tools synthesizes a successful EOSE.
      eoseTimeout: timeoutMs + 1000,
      onevent: (event) => {
        // `#h` matches any h tag; the relay keys the 9007 by its first one.
        const h = event.tags.find((tag) => tag[0] === 'h');
        if (h?.[1] === groupId) creators.add(event.pubkey);
      },
      oneose: () => finish(),
      oninvalidevent: () => finish(new Error('invalid 9007 response')),
      onclose: (reason) =>
        finish(new Error(`9007 read for ${groupId} closed: ${reason}`), true),
    });
  });
}

async function loadRooms(db, all) {
  try {
    await db.connect();
    const { rows } = await db.query(
      `SELECT t.sale_address, COALESCE(t.nostr_group_id, t.sale_address) AS group_id,
              t.nostr_room_state AS state, t.room_id, t.has_nostr_room,
              COALESCE(c.deleted, false) AS community_deleted
       FROM token t
       LEFT JOIN community_room c ON c.sale_address = t.sale_address
       WHERE t.sale_address IS NOT NULL
         AND t.nostr_room_state <> 'deleted'
         AND (t.room_id IS NOT NULL
              OR t.has_nostr_room
              OR t.nostr_room_state = 'created'
              OR (c.deleted IS NOT TRUE AND (
                  t.nostr_room_state <> 'none'
                  OR ($1 AND t.market_cap > 0 AND t.holders_count >= 2))))
       ORDER BY t.sale_address`,
      [all],
    );
    return rows;
  } finally {
    await db.end();
  }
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
  timeoutMs = READ_TIMEOUT_MS,
}) {
  const bot = getPublicKey(sk);
  const admin = await verifyRelayAdmin(relayUrl, bot);
  const rooms = await loadRooms(db, all);
  let relay;
  async function connect() {
    if (relay) await verifyRelayAdmin(relayUrl, bot);
    relay = await connectRelay(relayUrl, sk, timeoutMs);
  }

  async function read(groupId) {
    if (!relay?.connected) await connect();
    try {
      return await fetchGroupCreators(relay, groupId, admin, timeoutMs);
    } catch (error) {
      if (relay.connected) throw error;
      await connect();
      return fetchGroupCreators(relay, groupId, admin, timeoutMs);
    }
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
    };
    const createdWithout9007 = { rooms: 0, missing: 0 };
    const creatorKeys = new Map();
    for (const room of rooms) {
      let creators;
      try {
        creators = await read(room.group_id);
      } catch (error) {
        counts.unreadable += 1;
        console.log(
          JSON.stringify({
            ...room,
            status: 'read_failed',
            creators: null,
            ours: null,
            error: String(error?.message ?? error),
          }),
        );
        // Avoid spending a full connect timeout per remaining row during an outage.
        if (!relay?.connected) break;
        continue;
      }
      counts.checked += 1;
      for (const key of creators) {
        creatorKeys.set(key, (creatorKeys.get(key) ?? 0) + 1);
      }
      const blocked = room.state === 'blocked';
      const confirmed =
        room.state === 'created' ||
        room.room_id !== null ||
        room.has_nostr_room;
      if (confirmed) {
        createdWithout9007.rooms += 1;
        if (creators.size === 0) createdWithout9007.missing += 1;
      }
      const status = creatorStatus(creators, admin);
      const ours = status === 'ours';
      if (status === 'multiple' || (confirmed && status === 'no_evidence')) {
        counts.inconclusive += 1;
      }
      if (ours && !blocked) {
        counts.ours += 1;
        if (!full) continue;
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
        }),
      );
    }

    console.error(JSON.stringify({ admin, bot, ...counts }));
    console.error(
      `created rooms with no readable 9007: ${createdWithout9007.missing} of ${createdWithout9007.rooms}`,
    );
    const byCount = [...creatorKeys].sort((a, b) => b[1] - a[1]);
    for (const [key, n] of byCount.slice(0, 20)) {
      console.error(
        `creator ${key}${key === admin ? ' (relay admin)' : ''}: ${n}`,
      );
    }
    return counts.checked === counts.rooms && !counts.inconclusive ? 0 : 1;
  } finally {
    relay?.close();
  }
}

if (
  import.meta.main ??
  (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
) {
  try {
    process.exitCode = await census({
      db: database(),
      relayUrl: requireEnv('TG_RELAY_URL'),
      sk: decodeBotNsec(requireEnv('TG_BOT_NSEC')),
      all: process.argv.includes('--all'),
      full: process.argv.includes('--full'),
    });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
