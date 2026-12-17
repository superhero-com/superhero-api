import 'dotenv/config';
import { BaseSchema1718900000000 } from '@/migrations/1718900000000-BaseSchema';
import { PendingTokenHolderRepair1718900000056 } from '@/migrations/1718900000056-PendingTokenHolderRepair';
import {
  createIsolatedDatabase,
  MINIMAL_TOKEN_TABLE_SQL,
} from '@/test/harness/db';

const d = process.env.DB_HOST ? describe : describe.skip;

d('migrations', () => {
  it('apply in full to an empty database', async () => {
    const db = await createIsolatedDatabase({
      migrations: [__dirname + '/migrations/*.ts'],
    });
    try {
      const applied = await db.dataSource.runMigrations();
      expect(applied).toHaveLength(db.dataSource.migrations.length);
    } finally {
      await db.drop();
    }
  }, 120_000);

  it('skip the base schema on a database that already has tables', async () => {
    const db = await createIsolatedDatabase({
      migrations: [BaseSchema1718900000000],
      seedSql: [MINIMAL_TOKEN_TABLE_SQL],
    });
    try {
      await db.dataSource.runMigrations();
      const tables = await db.dataSource.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
      );
      expect(tables.map((t) => t.tablename)).toEqual(['migrations', 'token']);
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('adds and reverts pending holder repairs with existing tokens', async () => {
    const db = await createIsolatedDatabase({
      migrations: [PendingTokenHolderRepair1718900000056],
      seedSql: [
        'CREATE TABLE token (sale_address varchar PRIMARY KEY, has_nostr_room boolean NOT NULL)',
        "INSERT INTO token VALUES ('ct_sale', true)",
      ],
    });
    const ds = db.dataSource;
    try {
      await ds.runMigrations();
      expect(await ds.query('SELECT * FROM token')).toEqual([
        {
          sale_address: 'ct_sale',
          has_nostr_room: true,
          holder_repair_id: null,
        },
      ]);
      await ds.query('UPDATE token SET holder_repair_id = $1', [
        '20000000-0000-4000-8000-000000000001',
      ]);
      await ds.undoLastMigration();
      expect(await ds.query('SELECT * FROM token')).toEqual([
        { sale_address: 'ct_sale', has_nostr_room: true },
      ]);
    } finally {
      await db.drop();
    }
  }, 60_000);
});
