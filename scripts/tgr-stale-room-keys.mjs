#!/usr/bin/env node
/**
 * One-off cleanup for token-gated room seats that leaked before retired nostr keys
 * were tracked: a member who relinked or unlinked kept the old key in the room.
 *
 * Dry run (read-only) prints one JSON line per relay member that no
 * `room_membership` row uses and that is not the bot, a TG_ROOM_ADMINS key or an
 * already-retired key:
 *
 *   node scripts/tgr-stale-room-keys.mjs > candidates.jsonl
 *
 * It reads only the rooms the reconcile job visits; the stderr summary counts the
 * groups it skips as `unreconciled_rooms`. A key linked by an account with a row
 * in the room goes to stderr as a stale row instead: removing it would kick that
 * member.
 *
 * Review the lines, delete any key that must stay, then record the rest so the
 * reconcile job removes them from the relay:
 *
 *   node scripts/tgr-stale-room-keys.mjs --apply candidates.jsonl
 *
 * Env: DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_DATABASE, TG_RELAY_URL,
 * TG_BOT_NSEC, and optionally TG_ROOM_ADMINS and NOSTR_LINK_PROVIDER.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import WebSocket from 'ws';
import { Relay, useWebSocketImplementation } from 'nostr-tools/relay';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import { decodeBotNsec } from './tgr-bot-nsec.mjs';

const READ_TIMEOUT_MS = 10_000;
const HEX64 = /^[0-9a-f]{64}$/;

useWebSocketImplementation(WebSocket);

function toHex(value) {
  const trimmed = String(value ?? '').trim();
  if (HEX64.test(trimmed.toLowerCase())) return trimmed.toLowerCase();
  try {
    const decoded = nip19.decode(trimmed);
    return decoded.type === 'npub' ? decoded.data : null;
  } catch {
    return null;
  }
}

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

async function connectRelay(sk) {
  const relay = await Relay.connect(requireEnv('TG_RELAY_URL'));
  // Private rooms only serve 39002 to an authenticated relay admin. The
  // challenge arrives after the handshake, so retry until it has.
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

function fetchGroupMembers(relay, groupId) {
  return new Promise((resolve, reject) => {
    const members = new Set();
    let settled = false;
    // Closing the subscription fires `onclose`, so settle before closing.
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(members);
      sub.close();
    };
    const timer = setTimeout(
      () => finish(new Error(`39002 read for ${groupId} timed out`)),
      READ_TIMEOUT_MS,
    );
    const sub = relay.subscribe([{ kinds: [39002], '#d': [groupId] }], {
      eoseTimeout: READ_TIMEOUT_MS + 1000,
      onevent: (event) => {
        for (const tag of event.tags) {
          if (tag[0] === 'p' && typeof tag[1] === 'string') members.add(tag[1]);
        }
      },
      oneose: () => finish(),
      onclose: (reason) =>
        finish(new Error(`39002 read for ${groupId} closed: ${reason}`)),
    });
  });
}

async function dryRun() {
  const sk = decodeBotNsec(requireEnv('TG_BOT_NSEC'));
  const protectedKeys = new Set([getPublicKey(sk)]);
  for (const entry of (process.env.TG_ROOM_ADMINS ?? '').split(',')) {
    const hex = toHex(entry);
    if (hex) protectedKeys.add(hex);
  }

  const db = await connectDb();
  const relay = await connectRelay(sk);
  try {
    const provider = process.env.NOSTR_LINK_PROVIDER || 'nostr';
    const links = await db.query(
      `SELECT address, links->>$1 AS value FROM accounts WHERE links ? $1`,
      [provider],
    );
    const addressByKey = new Map();
    for (const row of links.rows) {
      const hex = toHex(row.value);
      if (hex) addressByKey.set(hex, row.address);
    }

    // Only rooms the reconcile job visits: it is what removes the applied keys.
    const rooms = await db.query(
      `SELECT t.sale_address, COALESCE(t.nostr_group_id, t.sale_address) AS group_id
       FROM token t
       LEFT JOIN community_room c ON c.sale_address = t.sale_address
       WHERE t.nostr_room_state = 'created'
         AND COALESCE(c.deleted, false) = false
       ORDER BY t.sale_address`,
    );
    // Groups membership-sync publishes to that reconcile never visits.
    const unreconciled = await db.query(
      `SELECT count(*)::int AS n
       FROM token t
       LEFT JOIN community_room c ON c.sale_address = t.sale_address
       WHERE t.room_id IS NOT NULL
         AND t.nostr_room_state IS DISTINCT FROM 'created'
         AND COALESCE(c.deleted, false) = false`,
    );

    let relayMembers = 0;
    let candidates = 0;
    let staleRows = 0;
    let failed = 0;
    for (const room of rooms.rows) {
      // A send on a closed socket rejects inside nostr-tools, unhandled.
      if (!relay.connected) {
        throw new Error(
          'relay connection lost: the candidate list is incomplete',
        );
      }
      let members;
      try {
        members = await fetchGroupMembers(relay, room.group_id);
      } catch (error) {
        failed += 1;
        console.error(`skip ${room.sale_address}: ${error.message}`);
        continue;
      }
      relayMembers += members.size;
      const known = await db.query(
        `SELECT member_pubkey AS pubkey, member_address FROM room_membership
         WHERE sale_address = $1
         UNION ALL
         SELECT pubkey, NULL FROM room_retired_pubkey
         WHERE sale_address = $1`,
        [room.sale_address],
      );
      const knownKeys = new Set(known.rows.map((row) => row.pubkey));
      const rowAddresses = new Set(known.rows.map((row) => row.member_address));
      for (const pubkey of members) {
        if (knownKeys.has(pubkey) || protectedKeys.has(pubkey)) continue;
        const linkedAddress = addressByKey.get(pubkey) ?? null;
        const line = JSON.stringify({
          sale_address: room.sale_address,
          pubkey,
          linked_address: linkedAddress,
        });
        if (linkedAddress && rowAddresses.has(linkedAddress)) {
          staleRows += 1;
          console.error(`stale row: ${line}`);
        } else {
          candidates += 1;
          console.log(line);
        }
      }
    }
    console.error(
      `rooms=${rooms.rows.length} unreadable=${failed} relay_members=${relayMembers} candidates=${candidates} ` +
        `stale_rows=${staleRows} unreconciled_rooms=${unreconciled.rows[0].n}`,
    );
  } finally {
    relay.close();
    await db.end();
  }
}

async function apply(file) {
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  for (const line of lines) {
    if (!line.sale_address || !HEX64.test(line.pubkey ?? '')) {
      throw new Error(`bad line: ${JSON.stringify(line)}`);
    }
  }

  const db = await connectDb();
  try {
    let recorded = 0;
    for (const line of lines) {
      // A row may have started using the key since the dry run.
      const result = await db.query(
        `INSERT INTO room_retired_pubkey (sale_address, pubkey, member_address)
         SELECT $1::varchar, $2::varchar, $3::varchar
         WHERE NOT EXISTS (
           SELECT 1 FROM room_membership
           WHERE sale_address = $1::varchar AND member_pubkey = $2::varchar
         )
         ON CONFLICT (sale_address, pubkey) DO NOTHING`,
        [
          line.sale_address,
          line.pubkey,
          line.linked_address ?? 'pre-fix-cleanup',
        ],
      );
      recorded += result.rowCount;
    }
    console.error(`lines=${lines.length} recorded=${recorded}`);
  } finally {
    await db.end();
  }
}

const applyIndex = process.argv.indexOf('--apply');
const run =
  applyIndex === -1 ? dryRun() : apply(process.argv[applyIndex + 1] ?? '');
run.catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
