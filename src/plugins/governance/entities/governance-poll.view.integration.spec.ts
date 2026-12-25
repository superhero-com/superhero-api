import 'dotenv/config';
import { getMetadataArgsStorage } from 'typeorm';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { BaseSchema1718900000000 } from '@/migrations/1718900000000-BaseSchema';
import { GovernancePollViewPerPoll1798286400000 } from '@/migrations/1798286400000-GovernancePollViewPerPoll';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { GovernancePoll } from './governance-poll.view';

const d = process.env.DB_HOST ? describe : describe.skip;

const POLL = 'ct_poll';
const MAX_INT = 2147483647;

/** The view as the migrations leave it. */
d('governance_poll_view (integration)', () => {
  let db: IsolatedDb;
  let calls: number;

  const store = async (
    fn: string,
    data: Record<string, unknown>,
    at: { height?: number; time?: number; nonce?: number } = {},
  ) => {
    calls += 1;
    const { height = 100, time = calls, nonce = calls } = at;
    await db.dataSource.getRepository(Tx).save({
      hash: `th_${calls}`,
      block_hash: `mh_${height}`,
      block_height: height,
      micro_index: '0',
      micro_time: String(time),
      signatures: [],
      type: 'ContractCallTx',
      function: fn,
      raw: { nonce },
      data: { governance: { _version: 3, data } },
      created_at: new Date(time),
    });
  };
  const register = (seqId: string, data: Record<string, unknown> = {}) =>
    store('add_poll', { poll_address: POLL, poll_seq_id: seqId, ...data });
  const vote = (
    voter: string,
    option: number,
    at?: Parameters<typeof store>[2],
    poll = POLL,
  ) => store('vote', { poll_address: poll, voter, option }, at);
  const revoke = (voter: string, at?: Parameters<typeof store>[2]) =>
    store('revoke_vote', { poll_address: POLL, voter }, at);
  const polls = () => db.dataSource.query('SELECT * FROM governance_poll_view');

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Tx],
      migrations: [
        BaseSchema1718900000000,
        GovernancePollViewPerPoll1798286400000,
      ],
    });
    await db.dataSource.runMigrations();
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  beforeEach(async () => {
    calls = 0;
    await db.dataSource.query('TRUNCATE txs');
  });

  it('lists a poll that was registered again once, as registered first', async () => {
    await register('10');
    await register('9', { author: 'ak_author' });
    await vote('ak_a', 0);

    expect(await polls()).toEqual([
      expect.objectContaining({
        hash: 'th_2',
        poll_seq_id: '9',
        author: 'ak_author',
        votes_count: 1,
      }),
    ]);
  });

  it('counts each account of a poll by its last call', async () => {
    await register('1');
    await vote('ak_changed', 0, { height: 101 });
    await vote('ak_kept', 0);
    await vote('ak_changed', 1, { height: 102 });
    await vote('ak_revoked', 1);
    await revoke('ak_revoked');
    await revoke('ak_again');
    await vote('ak_again', 1);
    await vote('ak_kept', 1, {}, 'ct_other_poll');

    expect(await polls()).toEqual([
      expect.objectContaining({
        votes_count: 3,
        votes_count_by_option: { '0': 1, '1': 2 },
        votes_revoked_count: 2,
      }),
    ]);
  });

  it('goes by the nonce when an account calls twice in one micro block', async () => {
    await register('1');
    await vote('ak_a', 1, { time: 50, nonce: 10 });
    await vote('ak_a', 0, { time: 50, nonce: 9 });
    await vote('ak_b', 0, { time: 50, nonce: 9 });
    await revoke('ak_b', { time: 50, nonce: 10 });

    expect(await polls()).toEqual([
      expect.objectContaining({
        votes_count: 1,
        votes_count_by_option: { '1': 1 },
      }),
    ]);
  });

  it('counts nothing for a poll without votes', async () => {
    await register('1');

    expect(await polls()).toEqual([
      expect.objectContaining({
        votes_count: 0,
        votes_count_by_option: {},
        votes_revoked_count: 0,
      }),
    ]);
  });

  it.each([
    [165543, 165543],
    [3_000_000_000, MAX_INT],
    [1e30, MAX_INT],
    [-3_000_000_000, 0],
    [undefined, null],
  ])('reads the close height %s as %s', async (close_height, expected) => {
    await register('1', { close_height });

    expect(await polls()).toEqual([
      expect.objectContaining({ close_height: expected }),
    ]);
  });

  it('is the view the entity describes, and can be put back', async () => {
    const definition = async () => {
      const [{ sql }] = await db.dataSource.query(
        `SELECT pg_get_viewdef('governance_poll_view') AS sql`,
      );
      const [{ value }] = await db.dataSource.query(
        `SELECT value FROM typeorm_metadata WHERE name = 'governance_poll_view'`,
      );
      return { sql, value };
    };
    const { expression } = getMetadataArgsStorage().tables.find(
      ({ target }) => target === GovernancePoll,
    )!;
    const migrated = await definition();
    expect(migrated.value).toBe((expression as string).trim());

    await db.dataSource.undoLastMigration();
    const before = await definition();
    expect(before).not.toEqual(migrated);
    await register('1');
    await register('2');
    expect(await polls()).toHaveLength(2);

    await db.dataSource.query(
      `CREATE OR REPLACE VIEW governance_poll_view AS ${expression}`,
    );
    expect((await definition()).sql).toBe(migrated.sql);
    await db.dataSource.runMigrations();
    expect(await definition()).toEqual(migrated);
  });
});
