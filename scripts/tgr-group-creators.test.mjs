import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from 'nostr-tools/pure';
import { census } from './tgr-group-creators.mjs';

const require = createRequire(import.meta.url);
require('ts-node/register/transpile-only');
const { startFakeRelay } = require('../test/harness/fake-relay.ts');

const sk = generateSecretKey();
const admin = getPublicKey(sk);
const other = generateSecretKey();

function creation(id, key, first = id) {
  return finalizeEvent(
    {
      kind: 9007,
      tags:
        first === id
          ? [['h', id]]
          : [
              ['h', first],
              ['h', id],
            ],
      content: '',
      created_at: 1,
    },
    key,
  );
}

function room(id, state = 'created') {
  return {
    sale_address: id,
    group_id: id,
    state,
    room_id: state === 'created' ? id : null,
    has_nostr_room: state === 'created',
  };
}

async function fixture(t, rows, options = {}) {
  const relay = await startFakeRelay({
    relayInfo: () => ({ pubkey: admin }),
    ...options,
  });
  t.after(() => relay.close());
  const db = {
    connect: t.mock.fn(),
    query: t.mock.fn(() => ({ rows })),
    end: t.mock.fn(),
  };
  const records = [];
  const logs = [];
  t.mock.method(console, 'log', (line) => records.push(JSON.parse(line)));
  t.mock.method(console, 'error', (line) => logs.push(line));
  return {
    db,
    relay,
    records,
    summary: () => JSON.parse(logs.find((line) => line.startsWith('{'))),
    run: (params) =>
      census({ db, relayUrl: relay.url, sk, timeoutMs: 1000, ...params }),
  };
}

test('reports failed reads separately from empty EOSE and continues on a live connection', async (t) => {
  const { run, db, relay, records, summary } = await fixture(
    t,
    [
      room('closed'),
      { ...room('legacy'), state: 'none', has_nostr_room: false },
      room('ours'),
    ],
    {
      onReq(send, sub, [filter]) {
        const [id] = filter['#h'];
        if (id === 'closed') return send(['CLOSED', sub, 'denied']);
        if (id === 'ours') send(['EVENT', sub, creation(id, sk)]);
        send(['EOSE', sub]);
      },
    },
  );
  assert.equal(await run({ all: true }), 1);
  assert.deepEqual(
    records.map((r) => [r.sale_address, r.status, r.creators]),
    [
      ['closed', 'read_failed', null],
      ['legacy', 'no_evidence', []],
    ],
  );
  assert.match(records[0].error, /denied/);
  assert.equal(summary().unreadable, 1);
  assert.equal(summary().inconclusive, 1);
  assert.equal(summary().checked, 2);
  assert.equal(summary().ours, 1);
  assert.equal(db.end.mock.callCount(), 1);
  assert.equal(db.query.mock.callCount(), 1);
  const [sql, params] = db.query.mock.calls[0].arguments;
  assert.match(sql, /^SELECT /);
  assert.deepEqual(params, [true]);
  assert.deepEqual(relay.events, []);
});

test('reauthenticates and repeats an interrupted room without trusting partial results', async (t) => {
  const { run, relay, records, summary } = await fixture(
    t,
    [room('first'), room('next', 'none')],
    {
      onReq(send, sub, [filter]) {
        const [id] = filter['#h'];
        if (relay.connections === 1) {
          send(['EVENT', sub, creation(id, other)]);
          relay.dropAll();
          return;
        }
        if (id === 'first') {
          send(['EVENT', sub, creation(id, other, 'different')]);
          send(['EVENT', sub, creation(id, sk)]);
        }
        send(['EOSE', sub]);
      },
    },
  );
  assert.equal(await run({ full: true }), 0);
  assert.equal(relay.authenticated, 2);
  assert.deepEqual(
    relay.reqs.map(([f]) => f['#h'][0]),
    ['first', 'first', 'next'],
  );
  assert.deepEqual(relay.reqs[0][1], {
    kinds: [9007],
    '#h': ['first'],
    authors: [admin],
  });
  assert.deepEqual(
    records.map((r) => [r.status, r.creators]),
    [
      ['ours', [admin]],
      ['no_evidence', []],
    ],
  );
  assert.equal(summary().checked, 2);
});

test('distinguishes foreign, multiple and already blocked groups', async (t) => {
  const { run, records } = await fixture(
    t,
    [room('foreign'), room('multiple'), room('blocked', 'blocked')],
    {
      onReq(send, sub, [filter]) {
        const [id] = filter['#h'];
        if (id !== 'foreign') send(['EVENT', sub, creation(id, sk)]);
        if (id !== 'blocked') send(['EVENT', sub, creation(id, other)]);
        send(['EOSE', sub]);
      },
    },
  );
  assert.equal(await run(), 1);
  assert.deepEqual(
    records.map((r) => [r.status, r.ours]),
    [
      ['foreign', false],
      ['multiple', false],
      ['ours', true],
    ],
  );
});

test('a wrong NIP-11 identity aborts before any reads', async (t) => {
  const { run, db, relay } = await fixture(t, [room('ours')]);
  await assert.rejects(run({ sk: other }), /inconclusive audit/);
  assert.equal(relay.connections, 0);
  assert.equal(db.connect.mock.callCount(), 0);
});

test('an admin change on reconnect leaves the interrupted room unverified', async (t) => {
  const { run, relay, records } = await fixture(t, [room('changed')], {
    relayInfo: () => ({
      pubkey: relay.connections ? getPublicKey(other) : admin,
    }),
    onReq: () => relay.dropAll(),
  });
  assert.equal(await run(), 1);
  assert.equal(relay.connections, 1);
  assert.equal(records[0].status, 'read_failed');
  assert.match(records[0].error, /inconclusive audit/);
});

test('a failed database connection is closed', async (t) => {
  const { run, db, relay } = await fixture(t, []);
  db.connect.mock.mockImplementation(() => {
    throw new Error('offline');
  });
  await assert.rejects(run(), /offline/);
  assert.equal(db.end.mock.callCount(), 1);
  assert.equal(relay.connections, 0);
});

test(
  'a hung upgrade terminates the audit with nonzero status',
  { timeout: 3000 },
  async (t) => {
    const server = createServer((_, res) =>
      res.end(JSON.stringify({ pubkey: admin })),
    );
    server.on('upgrade', (_, socket) => socket.on('error', () => {}));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const { run, records } = await fixture(t, [room('hung')]);
    assert.equal(
      await run({
        relayUrl: 'ws://127.0.0.1:' + server.address().port,
        timeoutMs: 100,
      }),
      1,
    );
    assert.match(records[0].error, /timed out/);
  },
);

test(
  'a stalled authentication closes the socket and reports incomplete coverage',
  { timeout: 3000 },
  async (t) => {
    const { run, relay, records, summary } = await fixture(
      t,
      [room('a'), room('b')],
      { challengeDelayMs: null },
    );
    assert.equal(await run({ timeoutMs: 100 }), 1);
    assert.match(records[0].error, /authentication timed out/);
    assert.equal(summary().checked, 0);
    assert.equal(summary().rooms, 2);
    for (let i = 0; i < 25 && relay.openSockets(); ++i) await delay(10);
    assert.equal(relay.openSockets(), 0);
  },
);

test(
  'a persistent read timeout retries once and cannot become empty EOSE',
  { timeout: 5000 },
  async (t) => {
    const { run, relay, records } = await fixture(t, [room('timeout')], {
      onReq() {},
    });
    assert.equal(await run({ timeoutMs: 250 }), 1);
    assert.equal(relay.authenticated, 2);
    assert.equal(records[0].status, 'read_failed');
    assert.match(records[0].error, /timed out/);
  },
);
