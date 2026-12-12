#!/usr/bin/env node
/**
 * Read-only census of who created each token room's relay group. The relay
 * answers "Group already exists" to any key, so a group another key created
 * first is not ours, even if the API marked the room created. Run it with
 * `--all` right before enabling the relay.
 *
 * A group is ours when the relay admin key (from NIP-11) wrote its 9007. Like
 * the relay, only a 9007 whose first `h` tag is the group id counts.
 *
 * Prints one JSON line per room that needs a look: created but not only ours
 * (another creator, or no readable 9007), and every `blocked` room with its
 * creators, so one that turns out to be ours can be unblocked:
 *
 *   node scripts/tgr-group-creators.mjs --all > not-ours.jsonl
 *
 * Covers rooms the API requested, created or blocked, skipping deleted
 * communities. `--all` adds roomless tokens the provisioning cron would request
 * (market cap > 0, ≥ 2 holders).
 *
 * If most created rooms print `creators: []`, this relay does not serve 9007s.
 * The stderr summary counts creator keys, so groups an older relay key made
 * show up as one large foreign key.
 *
 * Env: DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_DATABASE, TG_RELAY_URL,
 * TG_BOT_NSEC (to authenticate: private groups serve their events to the relay
 * admin only).
 */
import pg from 'pg';
import WebSocket from 'ws';
import { Relay, useWebSocketImplementation } from 'nostr-tools/relay';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { decodeBotNsec } from './tgr-bot-nsec.mjs';

const READ_TIMEOUT_MS = 10_000;
const HEX64 = /^[0-9a-f]{64}$/;

useWebSocketImplementation(WebSocket);

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function connectDb() {
  const client = new pg.Client({
    host: requireEnv('DB_HOST'),
    port: Number(process.env.DB_PORT ?? 5432),
    user: requireEnv('DB_USER'),
    password: process.env.DB_PASSWORD,
    database: requireEnv('DB_DATABASE'),
  });
  await client.connect();
  return client;
}

async function fetchRelayAdmin(relayUrl) {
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
  return pubkey;
}

async function connectRelay(relayUrl, sk) {
  const relay = await Relay.connect(relayUrl);
  // The challenge arrives after the handshake, so retry until it has.
  const deadline = Date.now() + READ_TIMEOUT_MS;
  for (;;) {
    try {
      await relay.auth(async (event) => finalizeEvent(event, sk));
      return relay;
    } catch (error) {
      const waiting = String(error?.message).includes('no challenge');
      if (!waiting || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

function fetchGroupCreators(relay, groupId, admin) {
  return new Promise((resolve, reject) => {
    const creators = new Set();
    let settled = false;
    // Closing the subscription fires `onclose`, so settle before closing.
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(creators);
      sub.close();
    };
    const timer = setTimeout(
      () => finish(new Error(`9007 read for ${groupId} timed out`)),
      READ_TIMEOUT_MS,
    );
    // The relay returns only the newest `max_limit` events per filter, so decoy
    // 9007s that also tag this id could push the admin's out of the first one.
    // No `limit` on either: the relay applies the smallest one to every filter.
    const filter = { kinds: [9007], '#h': [groupId] };
    const sub = relay.subscribe([filter, { ...filter, authors: [admin] }], {
      eoseTimeout: READ_TIMEOUT_MS + 1000,
      onevent: (event) => {
        // `#h` matches any h tag; the relay keys the 9007 by its first one.
        const h = event.tags.find((tag) => tag[0] === 'h');
        if (h?.[1] === groupId) creators.add(event.pubkey);
      },
      oneose: () => finish(),
      onclose: (reason) =>
        finish(new Error(`9007 read for ${groupId} closed: ${reason}`)),
    });
  });
}

async function main() {
  const relayUrl = requireEnv('TG_RELAY_URL');
  const sk = decodeBotNsec(requireEnv('TG_BOT_NSEC'));
  const bot = getPublicKey(sk);
  const admin = await fetchRelayAdmin(relayUrl);
  if (admin !== bot) {
    console.error(
      `bot key ${bot} is not the relay admin ${admin}: the API publishes ` +
        'nothing with it, and private groups will read as unreadable',
    );
  }
  const all = process.argv.includes('--all');

  const db = await connectDb();
  const relay = await connectRelay(relayUrl, sk);
  try {
    const rooms = await db.query(
      `SELECT t.sale_address, COALESCE(t.nostr_group_id, t.sale_address) AS group_id,
              t.nostr_room_state AS state, t.room_id
       FROM token t
       LEFT JOIN community_room c ON c.sale_address = t.sale_address
       WHERE t.sale_address IS NOT NULL
         AND COALESCE(c.deleted, false) = false
         AND (t.room_id IS NOT NULL
              OR t.nostr_room_state <> 'none'
              OR ($1 AND t.market_cap > 0 AND t.holders_count >= 2))
       ORDER BY t.sale_address`,
      [all],
    );

    const counts = {
      rooms: rooms.rows.length,
      ours: 0,
      not_ours: 0,
      blocked: 0,
      no_group: 0,
      unreadable: 0,
    };
    const createdWithout9007 = { rooms: 0, missing: 0 };
    const creatorKeys = new Map();
    for (const room of rooms.rows) {
      // A send on a closed socket rejects inside nostr-tools, unhandled.
      if (!relay.connected) {
        throw new Error('relay connection lost: the list is incomplete');
      }
      let creators;
      try {
        creators = await fetchGroupCreators(relay, room.group_id, admin);
      } catch (error) {
        counts.unreadable += 1;
        console.error(`skip ${room.sale_address}: ${error.message}`);
        continue;
      }
      for (const key of creators) {
        creatorKeys.set(key, (creatorKeys.get(key) ?? 0) + 1);
      }
      const blocked = room.state === 'blocked';
      const confirmed = room.state === 'created' || room.room_id !== null;
      if (confirmed) {
        createdWithout9007.rooms += 1;
        if (creators.size === 0) createdWithout9007.missing += 1;
      }
      const ours = creators.size === 1 && creators.has(admin);
      if (ours && !blocked) {
        counts.ours += 1;
        continue;
      }
      // A room not confirmed yet without a 9007 simply has no group yet.
      if (creators.size === 0 && !confirmed && !blocked) {
        counts.no_group += 1;
        continue;
      }
      counts[blocked ? 'blocked' : 'not_ours'] += 1;
      console.log(
        JSON.stringify({
          sale_address: room.sale_address,
          state: room.state,
          room_id: room.room_id,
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
  } finally {
    relay.close();
    await db.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
