import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// The command every container starts with, against a real database. Only the
// TypeORM CLI is replaced, by one that logs when it runs.
const skip = !process.env.DB_HOST && 'needs DB_HOST';
const options = { skip, timeout: 60_000 };
const SCRIPT = fileURLToPath(
  new URL('./migrate-with-lock.js', import.meta.url),
);
const DATABASE = `migrate_lock_test_${randomBytes(8).toString('hex')}`;
const connection = {
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 5432,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
};
const FAKE_CLI = `
const { appendFileSync, existsSync } = require('node:fs');
const log = (event) => appendFileSync('log', event + ' ' + process.env.REPLICA + '\\n');
log('start');
const finish = () => { log('end'); process.exit(Number(process.env.EXIT_CODE || 0)); };
if (process.env.KILLED) process.kill(process.pid, 'SIGKILL');
const wait = setInterval(() => { if (existsSync('release')) { clearInterval(wait); finish(); } }, 20);
`;

let admin;
let dir;
let running;

const eventually = async (condition, what) => {
  for (const until = Date.now() + 15_000; Date.now() < until;) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
};
const log = () =>
  existsSync(path.join(dir, 'log'))
    ? readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n')
    : [];
const release = () => writeFileSync(path.join(dir, 'release'), '');
const lockSessions = async (granted) =>
  (
    await admin.query(
      `SELECT l.pid FROM pg_locks l JOIN pg_database d ON d.oid = l.database
        WHERE l.locktype = 'advisory' AND d.datname = $1 AND l.granted = $2`,
      [DATABASE, granted],
    )
  ).rows.map(({ pid }) => pid);

/** Starts one container's migration step; resolves to its exit code and output. */
const start = (replica, env = {}) => {
  const child = spawn(process.execPath, [SCRIPT], {
    cwd: dir,
    env: {
      ...process.env,
      DB_HOST: connection.host,
      DB_DATABASE: DATABASE,
      REPLICA: replica,
      ...env,
    },
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exit = new Promise((resolve) =>
    child.on('close', (code) => resolve({ code, output })),
  );
  running.push({ child, exit });
  return exit;
};

before(async () => {
  if (skip) return;
  admin = new pg.Client({ ...connection, database: process.env.DB_DATABASE });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DATABASE}`);
});

after(async () => {
  if (skip) return;
  await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await admin.end();
});

beforeEach((t) => {
  dir = mkdtempSync(path.join(tmpdir(), 'migrate-lock-'));
  mkdirSync(path.join(dir, 'node_modules/typeorm'), { recursive: true });
  writeFileSync(path.join(dir, 'node_modules/typeorm/cli.js'), FAKE_CLI);
  running = [];
  // A failed test leaves migrations waiting, which would keep the run open.
  t.after(async () => {
    release();
    running.forEach(({ child }) => child.kill());
    await Promise.all(running.map(({ exit }) => exit));
    rmSync(dir, { recursive: true, force: true });
  });
});

test(
  'containers starting together migrate one after another',
  options,
  async () => {
    const both = [start('a'), start('b')];
    await eventually(
      async () => (await lockSessions(false)).length === 1,
      'one to wait',
    );
    await eventually(() => log().length === 1, 'the other to migrate');

    release();

    assert.deepEqual(
      (await Promise.all(both)).map(({ code }) => code),
      [0, 0],
    );
    const [first, second] = log()[0] === 'start a' ? ['a', 'b'] : ['b', 'a'];
    assert.deepEqual(log(), [
      `start ${first}`,
      `end ${first}`,
      `start ${second}`,
      `end ${second}`,
    ]);
  },
);

test(
  'a failed migration stops its container and lets the next one try',
  options,
  async () => {
    release();

    assert.equal((await start('a', { EXIT_CODE: '3' })).code, 3);
    assert.equal((await start('b')).code, 0);
  },
);

test(
  'a killed migration is not taken for a finished one',
  options,
  async () => {
    assert.notEqual((await start('a', { KILLED: '1' })).code, 0);
  },
);

test('nothing is migrated without the database', options, async () => {
  release();

  const { code } = await start('a', { DB_DATABASE: 'no_such_database' });

  assert.notEqual(code, 0);
  assert.deepEqual(log(), []);
});

test(
  'nothing is migrated when the connection drops before the lock is held',
  options,
  async (t) => {
    const proxy = net.createServer((client) => {
      const server = net.connect(connection.port, connection.host);
      client.on('error', () => {}).on('close', () => server.destroy());
      server.on('error', () => {}).on('close', () => client.destroy());
      server.pipe(client);
      client.on('data', (query) =>
        query.includes('idle_session_timeout')
          ? client.destroy()
          : server.write(query),
      );
    });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    t.after(() => proxy.close());
    release();

    const { code } = await start('a', {
      DB_HOST: '127.0.0.1',
      DB_PORT: String(proxy.address().port),
    });

    assert.notEqual(code, 0);
    assert.deepEqual(log(), []);
  },
);

test(
  'a container that loses its connection while it waits does not migrate',
  options,
  async () => {
    const first = start('a');
    await eventually(() => log().length === 1, 'the migration to start');
    const second = start('b');
    await eventually(
      async () => (await lockSessions(false)).length === 1,
      'the second to wait',
    );
    const [waiting] = await lockSessions(false);

    await admin.query('SELECT pg_terminate_backend($1)', [waiting]);

    assert.notEqual((await second).code, 0);
    release();
    assert.equal((await first).code, 0);
    assert.deepEqual(log(), ['start a', 'end a']);
  },
);

test(
  'the lock outlives the server’s limit for idle sessions',
  options,
  async (t) => {
    await admin.query(
      `ALTER DATABASE ${DATABASE} SET idle_session_timeout = '300ms'`,
    );
    t.after(() =>
      admin.query(`ALTER DATABASE ${DATABASE} RESET idle_session_timeout`),
    );
    const migration = start('a');
    await eventually(() => log().length === 1, 'the migration to start');

    await new Promise((resolve) => setTimeout(resolve, 1000));

    assert.equal((await lockSessions(true)).length, 1);
    release();
    assert.equal((await migration).code, 0);
  },
);

test(
  'a lost lock is reported, and the migration still decides the outcome',
  options,
  async () => {
    const migration = start('a');
    await eventually(() => log().length === 1, 'the migration to start');
    const [holder] = await lockSessions(true);

    await admin.query('SELECT pg_terminate_backend($1)', [holder]);
    await eventually(
      async () => (await lockSessions(true)).length === 0,
      'the session to end',
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();

    const { code, output } = await migration;
    assert.equal(code, 0, output);
    assert.match(
      output,
      /lost the connection for the advisory lock, so a running migration is no longer protected/,
    );
    assert.deepEqual(log(), ['start a', 'end a']);
  },
);
