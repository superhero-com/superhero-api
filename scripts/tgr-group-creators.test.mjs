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
import { NodeInvocationError } from '@aeternity/aepp-sdk';
import {
  capturePriorConfirmations,
  census,
  communityPrivacyReader,
} from './tgr-group-creators.mjs';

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
    previously_confirmed: state === 'created',
  };
}

function metadata(id, visibility, { createdAt = 1, access = ['closed'] } = {}) {
  return finalizeEvent(
    {
      kind: 39000,
      tags: [
        ['d', id],
        ['name', 'TKN'],
        [visibility],
        ...access.map((tag) => [tag]),
      ],
      content: '',
      created_at: createdAt,
    },
    sk,
  );
}

const createdByUs = (send, sub, [filter]) => {
  send(['EVENT', sub, creation(filter['#h'][0], sk)]);
  send(['EOSE', sub]);
};

async function fixture(t, rows, { metadataFor, ...options } = {}) {
  const relay = await startFakeRelay({
    relayInfo: () => ({ pubkey: admin }),
    ...options,
    onReq(send, sub, filters) {
      if (filters[0].kinds[0] !== 39000) {
        return options.onReq
          ? options.onReq(send, sub, filters)
          : send(['EOSE', sub]);
      }
      const [id] = filters[0]['#d'];
      for (const event of metadataFor?.(id) ?? [metadata(id, 'public')]) {
        send(['EVENT', sub, event]);
      }
      send(['EOSE', sub]);
    },
  });
  t.after(() => relay.close());
  const chainPrivacy = t.mock.fn(async () => false);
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
    chainPrivacy,
    summary: () => JSON.parse(logs.find((line) => line.startsWith('{'))),
    run: (params) =>
      census({
        db,
        relayUrl: relay.url,
        sk,
        chainPrivacy,
        timeoutMs: 1000,
        ...params,
      }),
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
      ['ours', 'ours', [admin]],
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
  assert.match(sql, /^WITH rooms AS/);
  assert.deepEqual(params, [true, [], false, false]);
  assert.deepEqual(relay.events, []);
});

test('captures historical room markers independently of current provisioning candidates', async (t) => {
  const prior = {
    ...room('old', 'failed'),
    room_id: 'old',
    community_deleted: true,
    nostr_room_created_at: null,
    previously_confirmed: true,
  };
  const db = {
    connect: t.mock.fn(),
    query: t.mock.fn(() => ({ rows: [prior] })),
    end: t.mock.fn(),
  };
  assert.deepEqual(await capturePriorConfirmations(db), [prior]);
  const [sql, params] = db.query.mock.calls[0].arguments;
  assert.match(sql, /t\.room_id IS NOT NULL/);
  assert.match(sql, /t\.nostr_room_created_at IS NOT NULL/);
  assert.match(sql, /previously_confirmed OR \(NOT \$3/);
  assert.deepEqual(params, [false, [], true, false]);
});

test('audits an explicitly preserved room after migration clears its only confirmation', async (t) => {
  const current = { ...room('old', 'failed'), community_deleted: true };
  const { db, run, records, summary } = await fixture(t, [current]);
  const priorConfirmations = [
    { ...current, room_id: 'old', previously_confirmed: true },
  ];
  assert.equal(await run({ priorConfirmations }), 1);
  const [sql, params] = db.query.mock.calls[0].arguments;
  assert.match(sql, /sale_address = ANY\(\$2::varchar\[\]\)/);
  assert.deepEqual(params, [false, ['old'], false, false]);
  assert.equal(records[0].status, 'no_evidence');
  assert.equal(records[0].previously_confirmed, true);
  assert.equal(summary().no_group, 0);
  assert.equal(summary().inconclusive, 1);
});

test('fails the audit when a preserved room no longer maps to the same group', async (t) => {
  const { run, relay } = await fixture(t, [
    { ...room('old', 'failed'), group_id: 'new' },
  ]);
  await assert.rejects(
    run({ priorConfirmations: [room('old')] }),
    /missing or changed room for prior confirmation old/,
  );
  assert.equal(relay.connections, 0);
});

test('fails the audit when a preserved room has conflicting legacy and current group IDs', async (t) => {
  const { run, db, relay } = await fixture(t, [room('sale')]);
  await assert.rejects(
    run({ priorConfirmations: [{ ...room('sale'), room_id: 'old' }] }),
    /prior confirmation sale has conflicting room_id old and group_id sale/,
  );
  assert.equal(db.connect.mock.callCount(), 0);
  assert.equal(relay.connections, 0);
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
    relay.reqs.map(([f]) => [f.kinds[0], (f['#h'] ?? f['#d'])[0]]),
    [
      [9007, 'first'],
      [9007, 'first'],
      [39000, 'first'],
      [9007, 'next'],
    ],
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

test('flags a created room whose relay visibility differs from the chain', async (t) => {
  const { run, records, summary, chainPrivacy } = await fixture(
    t,
    [
      room('match'),
      room('private'),
      // Re-indexing can reset the state while the room stays confirmed.
      { ...room('unstated'), state: 'none' },
      room('newest'),
    ],
    {
      onReq: createdByUs,
      metadataFor: (id) =>
        id === 'unstated'
          ? []
          : id === 'newest'
            ? [
                metadata(id, 'public'),
                metadata(id, 'private', { createdAt: 2 }),
              ]
            : [metadata(id, 'public')],
    },
  );
  chainPrivacy.mock.mockImplementation(async (sale) => sale !== 'match');

  assert.equal(await run(), 1);
  assert.deepEqual(
    records
      .filter((r) => r.privacy_mismatch)
      .map((r) => [
        r.sale_address,
        r.chain_private,
        r.relay_private,
        r.privacy_mismatch,
      ]),
    [
      ['private', true, false, true],
      ['unstated', true, null, true],
    ],
  );
  assert.equal(summary().ours, 4);
  assert.equal(summary().privacy_mismatch, 2);
});

test('an unreadable chain privacy leaves the room unchecked', async (t) => {
  const { run, records, summary, chainPrivacy } = await fixture(
    t,
    [room('ours')],
    { onReq: createdByUs },
  );
  chainPrivacy.mock.mockImplementation(async () => {
    throw new Error('node down');
  });

  assert.equal(await run(), 1);
  assert.equal(records[0].status, 'read_failed');
  assert.match(records[0].error, /node down/);
  assert.equal(summary().checked, 0);
  assert.equal(summary().unreadable, 1);
});

test('audits a requeued room in the manifest and checks deleted groups for remaining metadata', async (t) => {
  const { run, records, chainPrivacy } = await fixture(
    t,
    [
      room('unconfirmed', 'pending'),
      room('requeued', 'pending'),
      { ...room('deleted'), community_deleted: true },
      room('blocked', 'blocked'),
      room('foreign'),
    ],
    {
      onReq(send, sub, [filter]) {
        const [id] = filter['#h'];
        send(['EVENT', sub, creation(id, id === 'foreign' ? other : sk)]);
        send(['EOSE', sub]);
      },
    },
  );

  assert.equal(
    await run({ all: true, priorConfirmations: [room('requeued')] }),
    1,
  );
  assert.deepEqual(
    chainPrivacy.mock.calls.map((call) => call.arguments[0]),
    ['requeued'],
  );
  assert.equal(
    records.find((r) => r.sale_address === 'requeued').previously_confirmed,
    true,
  );
  assert.equal(
    records.find((r) => r.sale_address === 'deleted').historical_unresolved,
    true,
  );
});

test('flags open, missing closed, and conflicting visibility tags', async (t) => {
  const { run, records } = await fixture(
    t,
    [room('open'), room('no-closed'), room('both')],
    {
      onReq: createdByUs,
      metadataFor: (id) => [
        metadata(id, 'public', {
          access: {
            open: ['open', 'closed'],
            'no-closed': [],
            both: ['closed', 'private'],
          }[id],
        }),
      ],
    },
  );

  assert.equal(await run(), 1);
  assert.ok(
    records.every((r) => r.privacy_mismatch && r.historical_unresolved),
  );
  assert.deepEqual(
    records.map((r) => r.relay_private),
    [false, false, null],
  );
});

test('repairs a private historical room below provisioning thresholds and is idempotent', async (t) => {
  const token = { ...room('old'), market_cap: 0, holders_count: 1 };
  let visible = 'public';
  const { run, db, relay, records, chainPrivacy } = await fixture(t, [token], {
    onReq: createdByUs,
    metadataFor: (id) => [metadata(id, visible)],
    onEvent(send, event) {
      assert.equal(event.kind, 9002);
      assert.deepEqual(event.tags, [['h', 'old'], ['private'], ['closed']]);
      visible = 'private';
      send(['OK', event.id, true, '']);
    },
  });
  chainPrivacy.mock.mockImplementation(async () => true);
  const params = { repair: true, priorConfirmations: [room('old')] };

  assert.equal(await run(params), 0);
  assert.equal(await run(params), 0);
  assert.equal(relay.events.length, 1);
  assert.deepEqual(
    records.map((r) => r.repair),
    ['updated', 'unchanged'],
  );
  assert.deepEqual(
    records.map((r) => [r.state, r.room_id]),
    [
      ['created', 'old'],
      ['created', 'old'],
    ],
  );
  assert.ok(
    db.query.mock.calls.every(
      ({ arguments: [sql] }) => !/\bUPDATE\b/.test(sql),
    ),
  );
});

test('leaves an acknowledged edit unresolved when served metadata is still stale', async (t) => {
  const { run, relay, records, chainPrivacy } = await fixture(
    t,
    [room('old')],
    {
      onReq: createdByUs,
    },
  );
  chainPrivacy.mock.mockImplementation(async () => true);

  assert.equal(
    await run({ repair: true, priorConfirmations: [room('old')] }),
    1,
  );
  assert.equal(relay.events.length, 1);
  assert.equal(records[0].repair, 'unresolved');
  assert.match(records[0].error, /39000 does not confirm/);
});

test('refuses to edit foreign and unverifiable historical groups', async (t) => {
  const targets = [room('foreign'), room('missing'), room('unknown-policy')];
  const { run, relay, records, chainPrivacy } = await fixture(t, targets, {
    onReq(send, sub, [filter]) {
      const [id] = filter['#h'];
      if (id !== 'missing')
        send(['EVENT', sub, creation(id, id === 'foreign' ? other : sk)]);
      send(['EOSE', sub]);
    },
  });
  chainPrivacy.mock.mockImplementation(async () => {
    throw new Error('node offline');
  });

  assert.equal(await run({ repair: true, priorConfirmations: targets }), 1);
  assert.deepEqual(
    records.map((r) => r.repair),
    ['unresolved', 'unresolved', 'unresolved'],
  );
  assert.equal(relay.events.length, 0);
});

test('rechecks ownership before publishing a historical visibility edit', async (t) => {
  const target = room('old');
  let reads = 0;
  const { run, relay, records, chainPrivacy } = await fixture(t, [target], {
    onReq(send, sub, [filter]) {
      const [id] = filter['#h'];
      send(['EVENT', sub, creation(id, reads++ ? other : sk)]);
      send(['EOSE', sub]);
    },
  });
  chainPrivacy.mock.mockImplementation(async () => true);

  assert.equal(await run({ repair: true, priorConfirmations: [target] }), 1);
  assert.match(records[0].error, /ownership changed/);
  assert.equal(relay.events.length, 0);
});

test('reads a sale the factory has no community for as public', async () => {
  const read = communityPrivacyReader({
    factory: {
      get_community_management: async () => {
        throw new NodeInvocationError('Maps: Key does not exist');
      },
    },
    managementAt: () => assert.fail('no community to read'),
    verifySale: async (address) => address === 'ct_sale',
  });
  assert.equal(await read('ct_sale'), false);
  await assert.rejects(read('ct_sale', true), /factory has no community/);
  await assert.rejects(read('ct_other_network'), /could not be verified/);
});

test('reads community privacy and rejects anything else', async () => {
  const reader = (getManagement, state) =>
    communityPrivacyReader({
      factory: { get_community_management: getManagement },
      managementAt: async (address) => {
        assert.equal(address, 'ct_management');
        return { get_state: async () => ({ decodedResult: state }) };
      },
    });
  const community = async () => ({ decodedResult: 'ct_management' });

  assert.equal(await reader(community, { is_private: true })('ct_sale'), true);
  await assert.rejects(
    reader(community, { is_private: undefined })('ct_sale'),
    /missing community privacy for ct_sale/,
  );
  await assert.rejects(
    reader(async () => ({}))('ct_sale'),
    /missing community management/,
  );
  await assert.rejects(
    reader(async () => {
      throw new NodeInvocationError('Out of gas');
    })('ct_sale'),
    /Out of gas/,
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
    assert.deepEqual(
      records.map((r) => r.sale_address),
      ['a', 'b'],
    );
    assert.equal(summary().checked, 0);
    assert.equal(summary().rooms, 2);
    assert.equal(summary().historical_unresolved, 2);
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
