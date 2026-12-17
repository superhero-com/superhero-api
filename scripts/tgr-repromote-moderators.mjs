#!/usr/bin/env node
/**
 * One-off repair for on-chain moderators that the reconcile admin converge
 * demoted to plain members (it diffed the 39002 member list, not 39001). Run it
 * only once that fix is deployed, or the next reconcile pass demotes them again.
 *
 * Dry run (DB only) prints one JSON line per moderator that should be relay admin:
 *
 *   node scripts/tgr-repromote-moderators.mjs > moderators.jsonl
 *
 * Then publish a 9000 role=admin for each line whose row is unchanged and whose
 * key is still a member of the group. It never adds anyone to a group:
 *
 *   node scripts/tgr-repromote-moderators.mjs --apply moderators.jsonl
 *
 * Env: DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_DATABASE, and for --apply
 * TG_RELAY_URL and TG_BOT_NSEC.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import WebSocket from 'ws';
import { Relay, useWebSocketImplementation } from 'nostr-tools/relay';
import { finalizeEvent } from 'nostr-tools/pure';
import { decodeBotNsec } from './tgr-bot-nsec.mjs';

const READ_TIMEOUT_MS = 10_000;
const HEX64 = /^[0-9a-f]{64}$/;

// The rooms reconcile visits, as its converge demoted moderators only there.
const MODERATOR_ROWS = `
  SELECT m.sale_address, m.member_address, m.member_pubkey AS pubkey,
         COALESCE(t.nostr_group_id, t.sale_address) AS group_id
  FROM room_membership m
  JOIN token t ON t.sale_address = m.sale_address
  LEFT JOIN community_room c ON c.sale_address = m.sale_address
  WHERE m.role = 'admin'
    AND m.member_pubkey IS NOT NULL
    AND m.relay_state = 'added'
    AND t.nostr_room_state = 'created'
    AND COALESCE(c.deleted, false) = false
    AND NOT COALESCE(c.muted, '[]'::jsonb) ? m.member_address`;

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

async function connectRelay(sk) {
  const relay = await Relay.connect(requireEnv('TG_RELAY_URL'));
  // Same as tgr-stale-room-keys.mjs: the AUTH challenge comes after the handshake.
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
  const db = await connectDb();
  try {
    const { rows } = await db.query(
      `${MODERATOR_ROWS} ORDER BY m.sale_address, m.member_address`,
    );
    for (const row of rows) {
      console.log(
        JSON.stringify({
          sale_address: row.sale_address,
          member_address: row.member_address,
          pubkey: row.pubkey,
        }),
      );
    }
    console.error(`moderators=${rows.length}`);
  } finally {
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
    if (
      !line.sale_address ||
      !line.member_address ||
      !HEX64.test(line.pubkey ?? '')
    ) {
      throw new Error(`bad line: ${JSON.stringify(line)}`);
    }
  }

  const sk = decodeBotNsec(requireEnv('TG_BOT_NSEC'));
  const db = await connectDb();
  const relay = await connectRelay(sk);
  let published = 0;
  let changed = 0;
  let notMember = 0;
  let failed = 0;
  try {
    for (const line of lines) {
      // A send on a closed socket rejects inside nostr-tools, unhandled.
      if (!relay.connected) {
        throw new Error(
          'relay connection lost: the remaining lines were not applied',
        );
      }
      // The row may have changed since the dry run.
      const { rows } = await db.query(
        `${MODERATOR_ROWS}
           AND m.sale_address = $1
           AND m.member_address = $2
           AND m.member_pubkey = $3`,
        [line.sale_address, line.member_address, line.pubkey],
      );
      if (rows.length === 0) {
        changed += 1;
        console.error(`changed: ${JSON.stringify(line)}`);
        continue;
      }
      const groupId = rows[0].group_id;
      try {
        // A 9000 adds a non-member, so only promote a key the group still has.
        const members = await fetchGroupMembers(relay, groupId);
        if (!members.has(line.pubkey)) {
          notMember += 1;
          console.error(`not a member: ${JSON.stringify(line)}`);
          continue;
        }
        // A 9000 also rebuilds 39001, which a 9006 does not.
        const event = finalizeEvent(
          {
            kind: 9000,
            created_at: Math.floor(Date.now() / 1000),
            tags: [
              ['h', groupId],
              ['p', line.pubkey, 'admin'],
            ],
            content: '',
          },
          sk,
        );
        await relay.publish(event);
        published += 1;
      } catch (error) {
        failed += 1;
        console.error(
          `failed: ${JSON.stringify(line)}: ${error?.message ?? error}`,
        );
      }
    }
  } finally {
    console.error(
      `lines=${lines.length} published=${published} changed=${changed} ` +
        `not_member=${notMember} failed=${failed}`,
    );
    if (failed > 0) process.exitCode = 1;
    relay.close();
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
