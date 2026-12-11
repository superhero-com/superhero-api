import 'dotenv/config';
import BigNumber from 'bignumber.js';
import { DataSource } from 'typeorm';
import { CURRENCIES } from '@/configs';
import { TokenRefreshMarks1718900000049 } from '@/migrations/1718900000049-TokenRefreshMarks';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { TokenHolder } from '../entities/token-holders.entity';
import { TokenRefreshMark } from '../entities/token-refresh-mark.entity';
import { TokenRefreshScan } from '../entities/token-refresh-scan.entity';
import { TokenRefreshShadowHit } from '../entities/token-refresh-shadow-hit.entity';
import { Token } from '../entities/token.entity';
import { TokenFiatRefreshService } from './token-fiat-refresh.service';
import { TokenRefreshStateService } from './token-refresh-state.service';

const d = process.env.DB_HOST ? describe : describe.skip;

const ENTITIES = [
  Token,
  TokenHolder,
  TokenRefreshMark,
  TokenRefreshScan,
  TokenRefreshShadowHit,
];

d('TokenRefreshStateService (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let state: TokenRefreshStateService;

  const tokens = () => ds.getRepository(Token);
  const marks = async () =>
    (
      await ds.query(
        'SELECT sale_address FROM token_refresh_mark ORDER BY sale_address',
      )
    ).map((row) => row.sale_address);

  beforeAll(async () => {
    db = await createIsolatedDatabase({ migrations: [], entities: ENTITIES });
    ds = db.dataSource;
    await ds.synchronize();
    state = new TokenRefreshStateService(
      ds.getRepository(TokenRefreshMark),
      ds.getRepository(TokenRefreshScan),
      ds.getRepository(TokenRefreshShadowHit),
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await ds.query(
      'TRUNCATE token_refresh_mark, token_refresh_scan, token_refresh_shadow_hit, token_holder, token CASCADE',
    );
    await tokens().insert([
      {
        sale_address: 'ct_sale1',
        address: 'ct_aex9_1',
        dao_address: 'ct_dao1',
        owner_address: 'ct_dao1',
        beneficiary_address: 'ct_dao1',
        name: 'ONE',
        symbol: 'ONE',
      },
      {
        sale_address: 'ct_sale2',
        address: 'ct_aex9_2',
        dao_address: 'ct_dao2',
        owner_address: 'ak_owner2',
        beneficiary_address: 'ak_beneficiary2',
        factory_address: 'ct_factory',
        bonding_curve_address: 'ct_curve',
        creator_address: 'ak_creator2',
        name: 'TWO',
        symbol: 'TWO',
      },
      { sale_address: 'ct_sale3', name: 'THREE', symbol: 'THREE' },
    ]);
  });

  it.each([
    ['sale', 'ct_sale2'],
    ['token', 'ct_aex9_2'],
    ['DAO', 'ct_dao2'],
    ['owner', 'ak_owner2'],
    ['beneficiary', 'ak_beneficiary2'],
  ])('marks a token named by its %s address', async (_case, address) => {
    await expect(
      state.markTouched([address, 'ak_unrelated', 'ct_unknown']),
    ).resolves.toBe(1);

    expect(await marks()).toEqual(['ct_sale2']);
  });

  // Every token shares the factory and curve: matching them would mark all.
  it('ignores the factory, bonding curve and creator addresses', async () => {
    await expect(
      state.markTouched(['ct_factory', 'ct_curve', 'ak_creator2']),
    ).resolves.toBe(0);

    expect(await marks()).toEqual([]);
  });

  it('marks each token once, however many of its addresses appear', async () => {
    await expect(
      state.markTouched(['ct_sale1', 'ct_aex9_1', 'ct_dao1', 'ct_dao2']),
    ).resolves.toBe(2);

    expect(await marks()).toEqual(['ct_sale1', 'ct_sale2']);
  });

  // A DAO set by a vote is stored only as owner and beneficiary, in ak_ form,
  // while every call to it names it ct_.
  it('matches an id in its ak_ or ct_ form', async () => {
    await tokens().insert({
      sale_address: 'ct_sale4',
      dao_address: 'ct_olddao4',
      owner_address: 'ak_newdao4',
      beneficiary_address: 'ak_newdao4',
      name: 'FOUR',
      symbol: 'FOUR',
    });

    await expect(state.markTouched(['ct_newdao4', 'ak_dao2'])).resolves.toBe(2);

    expect(await marks()).toEqual(['ct_sale2', 'ct_sale4']);
  });

  it('renews the version on a second mark, so an older refresh cannot clear it', async () => {
    await state.mark(['ct_sale1']);
    const first = await state.markVersion('ct_sale1');
    await state.markTouched(['ct_aex9_1']);
    const second = await state.markVersion('ct_sale1');

    expect(second).not.toBe(first);
    await expect(state.clearMark('ct_sale1', first)).resolves.toBe(false);
    expect(await marks()).toEqual(['ct_sale1']);
    await expect(state.clearMark('ct_sale1', second)).resolves.toBe(true);
    expect(await marks()).toEqual([]);
    expect(await state.markVersion('ct_sale1')).toBeNull();
  });

  // The DB config drops null and undefined from where clauses, so without a
  // guard this would delete the mark whatever its version.
  it.each([undefined, null])(
    'clears nothing without a version (%p)',
    async (version) => {
      await state.mark(['ct_sale1']);

      await expect(state.clearMark('ct_sale1', version)).resolves.toBe(false);
      expect(await marks()).toEqual(['ct_sale1']);
    },
  );

  it('ignores sale addresses without a token row', async () => {
    await expect(state.mark(['ct_sale3', 'ct_gone'])).resolves.toBe(1);

    expect(await marks()).toEqual(['ct_sale3']);
  });

  it('marks every token', async () => {
    await state.mark(['ct_sale1']);
    await expect(state.countMarks()).resolves.toBe(1);

    await expect(state.markAll()).resolves.toBe(3);
    expect(await marks()).toEqual(['ct_sale1', 'ct_sale2', 'ct_sale3']);
    await expect(state.countMarks()).resolves.toBe(3);
  });

  it('marks each token in exactly one rotation slice', async () => {
    await tokens().insert(
      Array.from({ length: 60 }, (_, i) => ({
        sale_address: `ct_rotation${i}`,
        name: `ROTATION${i}`,
        symbol: `ROTATION${i}`,
      })),
    );

    let marked = 0;
    for (let slice = 0; slice < 30; slice++) {
      marked += await state.markSlice(slice, 30);
    }

    // A token in two slices would count twice, one in none would be missing.
    expect(marked).toBe(63);
    await expect(state.countMarks()).resolves.toBe(63);
  });

  it('drops the mark of a deleted token', async () => {
    await state.markAll();

    await tokens().delete('ct_sale2');

    expect(await marks()).toEqual(['ct_sale1', 'ct_sale3']);
  });

  // Neither sale address nor insertion order gives this order.
  it('lists marked tokens oldest first', async () => {
    await state.mark(['ct_sale1']);
    await state.mark(['ct_sale3']);
    await ds.query(
      `UPDATE token_refresh_mark SET marked_at = now() - interval '1 hour' WHERE sale_address = 'ct_sale3'`,
    );

    await expect(state.markedSaleAddresses()).resolves.toEqual([
      'ct_sale3',
      'ct_sale1',
    ]);
  });

  it('keeps one scan checkpoint', async () => {
    await expect(state.scannedHeight()).resolves.toBeNull();

    await state.setScannedHeight(1000);
    await state.setScannedHeight(1500);

    await expect(state.scannedHeight()).resolves.toBe(1500);
    expect(await ds.query('SELECT * FROM token_refresh_scan')).toHaveLength(1);

    await state.clearScannedHeight();
    await expect(state.scannedHeight()).resolves.toBeNull();
  });

  describe('shadow hits', () => {
    const hits = async () =>
      ds.query(
        `SELECT sale_address, hit_at::text AS hit_at
         FROM token_refresh_shadow_hit ORDER BY sale_address`,
      );
    const hitAt = (sale: string, at: string) =>
      ds.query(
        'UPDATE token_refresh_shadow_hit SET hit_at = $2 WHERE sale_address = $1',
        [sale, at],
      );

    it('records a hit once, keeping its first time, and ignores unknown tokens', async () => {
      await state.recordShadowHit('ct_sale1');
      await hitAt('ct_sale1', '2026-12-01T10:00:00Z');
      const first = await hits();

      await state.recordShadowHit('ct_sale1');
      await state.recordShadowHit('ct_gone');

      expect(await hits()).toEqual(first);
      expect(first).toHaveLength(1);
    });

    it('takes the hits recorded before the given time, telling marked tokens from misses', async () => {
      for (const sale of ['ct_sale1', 'ct_sale2', 'ct_sale3']) {
        await state.recordShadowHit(sale);
      }
      await hitAt('ct_sale1', '2026-12-01T10:00:00Z');
      await hitAt('ct_sale2', '2026-12-01T11:00:00Z');
      await hitAt('ct_sale3', '2026-12-02T10:00:01Z');
      await state.mark(['ct_sale1']);
      const runStart = new Date('2026-12-02T10:00:00Z');

      await expect(state.takeShadowHits(runStart)).resolves.toEqual([
        { sale_address: 'ct_sale1', explained: true },
        { sale_address: 'ct_sale2', explained: false },
      ]);

      // The newer hit waits for the next scan; taken ones are gone.
      expect((await hits()).map((hit) => hit.sale_address)).toEqual([
        'ct_sale3',
      ]);
      await expect(state.takeShadowHits(runStart)).resolves.toEqual([]);
    });

    it('clears every hit, whatever its time', async () => {
      await state.recordShadowHit('ct_sale1');
      await state.recordShadowHit('ct_sale2');
      await hitAt('ct_sale1', '2026-12-01T10:00:00Z');

      await state.clearShadowHits();

      expect(await hits()).toEqual([]);
    });
  });

  it('digests the stored holder set', async () => {
    const holders = ds.getRepository(TokenHolder);
    await expect(state.holdersSnapshot('ct_sale1')).resolves.toEqual({
      holders_count: 0,
      digest: null,
    });

    await holders.insert([
      {
        id: 'ak_a_ct_aex9_1',
        aex9_address: 'ct_aex9_1',
        address: 'ak_a',
        balance: new BigNumber(5),
      },
      {
        id: 'ak_b_ct_aex9_1',
        aex9_address: 'ct_aex9_1',
        address: 'ak_b',
        balance: new BigNumber(7),
      },
      {
        id: 'ak_a_ct_aex9_2',
        aex9_address: 'ct_aex9_2',
        address: 'ak_a',
        balance: new BigNumber(1),
      },
    ]);
    await tokens().update('ct_sale1', { holders_count: 2 });
    const before = await state.holdersSnapshot('ct_sale1');

    // Rewriting the same values leaves the digest alone.
    await holders.upsert(
      [
        {
          id: 'ak_a_ct_aex9_1',
          aex9_address: 'ct_aex9_1',
          address: 'ak_a',
          balance: new BigNumber(5),
        },
      ],
      { conflictPaths: ['id'] },
    );
    await ds.query(
      `UPDATE token_holder SET balance = 2 WHERE id = 'ak_a_ct_aex9_2'`,
    );
    expect(await state.holdersSnapshot('ct_sale1')).toEqual(before);
    expect(before.holders_count).toBe(2);

    await ds.query(
      `UPDATE token_holder SET balance = 6 WHERE id = 'ak_b_ct_aex9_1'`,
    );
    const moved = await state.holdersSnapshot('ct_sale1');
    expect(moved.digest).not.toBe(before.digest);
    await expect(state.holdersSnapshot('ct_gone')).resolves.toBeNull();
  });
});

d('TokenFiatRefreshService (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;

  const rates = Object.fromEntries(
    CURRENCIES.map(({ code }, index) => [code, 0.0123 * (index + 1)]),
  );
  const priceData = async (amount: BigNumber) =>
    Object.fromEntries([
      ['ae', amount],
      ...CURRENCIES.map(({ code }) => [code, amount.multipliedBy(rates[code])]),
    ]);
  const stored = async (sale: string) =>
    (
      await ds.query(
        `SELECT price_data::text AS price_data,
                sell_price_data::text AS sell_price_data,
                market_cap_data::text AS market_cap_data
         FROM token WHERE sale_address = $1`,
        [sale],
      )
    )[0];

  beforeAll(async () => {
    db = await createIsolatedDatabase({ migrations: [], entities: [Token] });
    ds = db.dataSource;
    await ds.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  const amounts = {
    price: new BigNumber('0.000000063'),
    sell_price: new BigNumber('0.0000000598'),
    market_cap: new BigNumber('123456.000000063'),
  };

  beforeEach(async () => {
    await ds.query('TRUNCATE token CASCADE');
    for (const sale of ['ct_job', 'ct_sweep']) {
      await ds.getRepository(Token).insert({
        sale_address: sale,
        name: sale,
        symbol: sale,
        ...amounts,
      });
    }
  });

  const service = (
    getPriceData = priceData,
    gateway = { handleTokenUpdated: jest.fn() },
  ) =>
    new TokenFiatRefreshService(
      ds.getRepository(Token),
      { getPriceData } as any,
      gateway as any,
    );

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Rows inserted out of key order, read one per batch: the cursor only
  // works if each batch comes back in key order.
  it('refreshes every token across batches', async () => {
    for (const sale of ['ct_c', 'ct_a', 'ct_b']) {
      await ds.getRepository(Token).insert({
        sale_address: sale,
        name: sale,
        symbol: sale,
        ...amounts,
      });
    }
    jest.replaceProperty(TokenFiatRefreshService as any, 'BATCH_SIZE', 1);
    const gateway = { handleTokenUpdated: jest.fn() };

    await expect(service(priceData, gateway).refreshAll(0)).resolves.toEqual({
      written: 5,
      skipped: 0,
      stoppedEarly: false,
    });
    expect(
      gateway.handleTokenUpdated.mock.calls
        .map(([update]) => update.sale_address)
        .sort(),
    ).toEqual(['ct_a', 'ct_b', 'ct_c', 'ct_job', 'ct_sweep']);
  });

  it.each(['price', 'sell_price', 'market_cap'] as const)(
    'keeps a trade refresh of %s that lands between its read and its write',
    async (column) => {
      const tradeRefresh = jest.fn(async (amount: BigNumber) => {
        if (tradeRefresh.mock.calls.length === 2) {
          await ds.query(
            `UPDATE token SET ${column} = 0.00000007, ${column}_data = '{"ae":"7e-8"}' WHERE sale_address = 'ct_job'`,
          );
        }
        return priceData(amount);
      });

      await expect(service(tradeRefresh).refreshAll(0)).resolves.toEqual({
        written: 1,
        skipped: 1,
        stoppedEarly: false,
      });

      expect((await stored('ct_job'))[`${column}_data`]).toBe('{"ae":"7e-8"}');
      expect((await stored('ct_sweep'))[`${column}_data`]).toBe(
        JSON.stringify(await priceData(amounts[column])),
      );
    },
  );
});

d('TokenRefreshMarks1718900000049 (integration)', () => {
  let db: IsolatedDb;

  beforeAll(async () => {
    db = await createIsolatedDatabase({ migrations: [], entities: ENTITIES });
    await db.dataSource.synchronize();
    await db.dataSource.query(
      'DROP TABLE token_refresh_mark, token_refresh_scan, token_refresh_shadow_hit',
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  it('builds the tables the entities describe, and removes them', async () => {
    const migration = new TokenRefreshMarks1718900000049();
    const queryRunner = db.dataSource.createQueryRunner();
    try {
      await migration.up(queryRunner);
      // Re-running is harmless.
      await migration.up(queryRunner);

      const pending = await db.dataSource.driver.createSchemaBuilder().log();
      // Both directions: a DROP INDEX names no table, so an index only the
      // migration has shows up only in the down queries.
      for (const queries of [pending.upQueries, pending.downQueries]) {
        expect(
          queries
            .map((query) => query.query)
            .filter((query) => query.includes('token_refresh')),
        ).toEqual([]);
      }

      await migration.down(queryRunner);
      const left = await db.dataSource.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_name LIKE 'token_refresh%'`,
      );
      expect(left).toEqual([]);
    } finally {
      await queryRunner.release();
    }
  });
});
