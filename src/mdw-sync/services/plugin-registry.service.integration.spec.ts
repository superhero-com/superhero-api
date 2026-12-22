import 'dotenv/config';
import { DataSource, Repository } from 'typeorm';
import { Plugin } from '@/plugins/plugin.interface';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { PluginSyncState } from '../entities/plugin-sync-state.entity';
import { PluginRegistryService } from './plugin-registry.service';

/**
 * Plugin checkpoints decide what each plugin re-indexes after a deploy: a new
 * plugin starts at its start height, a restart resumes, a version bump
 * rebuilds. Every replica runs this on boot, against the real table and its
 * primary key.
 */

const d = process.env.DB_HOST ? describe : describe.skip;

function plugin(name: string, version: number, startFromHeight: number) {
  return { name, version, startFromHeight: () => startFromHeight } as Plugin;
}

d('PluginRegistryService checkpoints (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let states: Repository<PluginSyncState>;

  const boot = (plugins: Plugin[], repo = states) =>
    new PluginRegistryService(plugins, repo).initializePluginSyncStates();

  const rows = async () =>
    (
      await ds.query(
        `SELECT plugin_name, version, last_synced_height, backward_synced_height,
                live_synced_height, start_from_height
           FROM plugin_sync_state ORDER BY plugin_name`,
      )
    ).map((row) => ({ ...row }));

  const seed = (row: Partial<PluginSyncState>) =>
    ds.query(
      `INSERT INTO plugin_sync_state
         (plugin_name, version, last_synced_height, backward_synced_height,
          live_synced_height, start_from_height)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        row.plugin_name,
        row.version,
        row.last_synced_height,
        row.backward_synced_height ?? null,
        row.live_synced_height ?? null,
        row.start_from_height,
      ],
    );

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      migrations: [],
      entities: [PluginSyncState],
    });
    ds = db.dataSource;
    await ds.synchronize();
    states = ds.getRepository(PluginSyncState);
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await ds.query('TRUNCATE plugin_sync_state');
  });

  it('starts each new plugin just below its start height', async () => {
    await boot([plugin('social', 1, 100), plugin('bcl', 3, 5000)]);

    expect(await rows()).toEqual([
      {
        plugin_name: 'bcl',
        version: 3,
        last_synced_height: 4999,
        backward_synced_height: null,
        live_synced_height: null,
        start_from_height: 5000,
      },
      {
        plugin_name: 'social',
        version: 1,
        last_synced_height: 99,
        backward_synced_height: null,
        live_synced_height: null,
        start_from_height: 100,
      },
    ]);
  });

  it('resumes after a restart and fills in missing backward/live heights from progress', async () => {
    await seed({
      plugin_name: 'social',
      version: 1,
      last_synced_height: 12_345,
      start_from_height: 100,
    });
    await seed({
      plugin_name: 'bcl',
      version: 3,
      last_synced_height: 9000,
      backward_synced_height: 6000,
      live_synced_height: 9100,
      start_from_height: 5000,
    });

    await boot([plugin('social', 1, 100), plugin('bcl', 3, 5000)]);

    expect(await rows()).toEqual([
      {
        plugin_name: 'bcl',
        version: 3,
        last_synced_height: 9000,
        backward_synced_height: 6000,
        live_synced_height: 9100,
        start_from_height: 5000,
      },
      {
        plugin_name: 'social',
        version: 1,
        last_synced_height: 12_345,
        backward_synced_height: 12_345,
        live_synced_height: 12_345,
        start_from_height: 100,
      },
    ]);
  });

  it('fills in backward/live heights on the second boot, then changes nothing', async () => {
    const plugins = [plugin('social', 1, 100), plugin('bcl', 3, 5000)];
    const heights = async () =>
      (await rows()).map((row) => [
        row.plugin_name,
        row.backward_synced_height,
        row.live_synced_height,
      ]);

    await boot(plugins);
    expect(await heights()).toEqual([
      ['bcl', null, null],
      ['social', null, null],
    ]);

    await boot(plugins);
    const afterSecond = await rows();
    expect(await heights()).toEqual([
      ['bcl', 4999, 4999],
      ['social', 99, 99],
    ]);

    await boot(plugins);
    expect(await rows()).toEqual(afterSecond);
  });

  it('rewinds only the plugin whose version changed, to rebuild its data', async () => {
    await seed({
      plugin_name: 'social',
      version: 1,
      last_synced_height: 12_345,
      backward_synced_height: 0,
      live_synced_height: 12_345,
      start_from_height: 100,
    });
    await seed({
      plugin_name: 'bcl',
      version: 3,
      last_synced_height: 9000,
      backward_synced_height: 6000,
      live_synced_height: 9100,
      start_from_height: 5000,
    });

    await boot([plugin('social', 2, 150), plugin('bcl', 3, 5000)]);

    expect(await rows()).toEqual([
      {
        plugin_name: 'bcl',
        version: 3,
        last_synced_height: 9000,
        backward_synced_height: 6000,
        live_synced_height: 9100,
        start_from_height: 5000,
      },
      {
        plugin_name: 'social',
        version: 2,
        last_synced_height: 149,
        backward_synced_height: null,
        live_synced_height: null,
        start_from_height: 150,
      },
    ]);
  });

  it('lets two replicas boot at the same moment: neither fails and each plugin gets one checkpoint', async () => {
    const poolMax = (ds.options as { extra?: { max?: number } }).extra?.max;
    if (poolMax !== undefined && poolMax < 2) {
      throw new Error(
        `Two replicas need two connections at once, but DB_POOL_MAX is ${poolMax}.`,
      );
    }
    // Both replicas must read "no checkpoint" before either writes one, so
    // their first lookups wait for each other.
    let arrived = 0;
    let open!: () => void;
    const bothLooked = new Promise<void>((resolve) => (open = resolve));
    const conflicts: unknown[] = [];
    const replicaRepository = () =>
      new Proxy(states, {
        get(target, prop, receiver) {
          if (prop === 'findOne') {
            return async (...args: Parameters<typeof target.findOne>) => {
              const found = await target.findOne(...args);
              if (++arrived === 2) open();
              await bothLooked;
              return found;
            };
          }
          if (prop === 'save') {
            return async (...args: [PluginSyncState]) => {
              try {
                return await target.save(...args);
              } catch (error) {
                conflicts.push(error);
                throw error;
              }
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    const plugins = [plugin('social', 1, 100)];

    await expect(
      Promise.all([
        boot(plugins, replicaRepository()),
        boot(plugins, replicaRepository()),
      ]),
    ).resolves.toBeDefined();

    // The race really happened: one insert lost on the primary key.
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ code: '23505' });
    expect(await rows()).toEqual([
      {
        plugin_name: 'social',
        version: 1,
        last_synced_height: 99,
        backward_synced_height: null,
        live_synced_height: null,
        start_from_height: 100,
      },
    ]);
  });

  it('refuses to start indexing when a checkpoint cannot be written', async () => {
    // e.g. a start height parsed from a missing env var
    const misconfigured = plugin('social', 1, Number.NaN);

    await expect(boot([misconfigured])).rejects.toThrow();
    expect(await rows()).toEqual([]);
  });
});
