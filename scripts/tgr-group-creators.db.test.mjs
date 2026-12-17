import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import BigNumber from 'bignumber.js';
import pg from 'pg';
import { capturePriorConfirmations, loadRooms } from './tgr-group-creators.mjs';

// Runs where the Jest integration specs run: with DB_HOST in the environment.
const skip = !process.env.DB_HOST && 'needs DB_HOST';
let db;

before(async () => {
  if (skip) return;
  const require = createRequire(import.meta.url);
  require('reflect-metadata');
  require('ts-node/register/transpile-only');
  require('tsconfig-paths/register');
  const { createIsolatedDatabase } = require('../test/harness/db.ts');
  const { Token } = require('../src/tokens/entities/token.entity.ts');
  const {
    CommunityRoom,
  } = require('../src/token-gated-rooms/entities/community-room.entity.ts');
  db = await createIsolatedDatabase({
    migrations: [],
    entities: [Token, CommunityRoom],
  });
  await db.dataSource.synchronize();
  const token = (sale, fields = {}) => ({
    sale_address: sale,
    address: `ct_token_${sale}`,
    name: sale,
    symbol: sale,
    owner_address: `ak_owner_${sale}`,
    creator_address: `ak_creator_${sale}`,
    market_cap: new BigNumber(1000),
    holders_count: 2,
    ...fields,
  });
  await db.dataSource.getRepository(Token).insert([
    token('created', {
      nostr_room_state: 'created',
      room_id: 'created',
      market_cap: new BigNumber(0),
      holders_count: 1,
    }),
    token('room_id', { nostr_room_state: 'pending', room_id: 'room_id' }),
    token('flagged', { has_nostr_room: true }),
    token('stamped', {
      nostr_room_state: 'failed',
      nostr_room_created_at: new Date(),
    }),
    token('renamed', {
      nostr_room_state: 'created',
      nostr_group_id: 'group',
      room_id: 'group',
    }),
    token('blocked', { nostr_room_state: 'blocked' }),
    token('candidate'),
    token('worthless', { market_cap: new BigNumber(0) }),
    token('retired', { nostr_room_state: 'pending' }),
    token('deleted', { nostr_room_state: 'deleted', room_id: 'deleted' }),
  ]);
  await db.dataSource.getRepository(CommunityRoom).insert({
    sale_address: 'retired',
    token_address: 'ct_token_retired',
    symbol: 'retired',
    owner_address: 'ak_owner_retired',
    is_private: false,
    min_token_threshold: new BigNumber(0),
    deleted: true,
  });
});

after(() => db?.drop());

const client = () =>
  new pg.Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: db.name,
  });
const confirmed = [
  'created',
  'deleted',
  'flagged',
  'renamed',
  'room_id',
  'stamped',
];
const saleAddresses = (rows) => rows.map((row) => row.sale_address);

test('captures every room with a confirmation marker', { skip }, async () => {
  const rows = await capturePriorConfirmations(client());
  assert.deepEqual(saleAddresses(rows), confirmed);
  assert.ok(rows.every((row) => row.previously_confirmed === true));
  assert.equal(
    rows.find((row) => row.sale_address === 'renamed').group_id,
    'group',
  );
});

test(
  'audits confirmed and provisioned rooms, candidates only with --all',
  { skip },
  async () => {
    const provisioned = ['blocked', ...confirmed].sort();
    assert.deepEqual(saleAddresses(await loadRooms(client())), provisioned);
    assert.deepEqual(
      saleAddresses(await loadRooms(client(), { all: true })),
      [...provisioned, 'candidate'].sort(),
    );
  },
);

test(
  'selects only audited targets for repair, regardless of current room state or provisioning thresholds',
  { skip },
  async () => {
    const rows = await loadRooms(client(), {
      priorSaleAddresses: ['created', 'retired', 'deleted'],
      repairOnly: true,
    });
    assert.deepEqual(saleAddresses(rows), ['created', 'deleted', 'retired']);
    assert.equal(rows[0].state, 'created');
    assert.equal(rows[0].room_id, 'created');
  },
);

test(
  'audits a preserved room whose community was deleted',
  { skip },
  async () => {
    const rows = await loadRooms(client(), { priorSaleAddresses: ['retired'] });
    const retired = rows.find((row) => row.sale_address === 'retired');
    assert.equal(retired.community_deleted, true);
    assert.equal(retired.previously_confirmed, false);
  },
);
