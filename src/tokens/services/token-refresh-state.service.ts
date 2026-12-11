import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { TokenRefreshMark } from '../entities/token-refresh-mark.entity';
import { TokenRefreshScan } from '../entities/token-refresh-scan.entity';
import { TokenRefreshShadowHit } from '../entities/token-refresh-shadow-hit.entity';

const SCAN_ID = 'touched-tokens';

const OTHER_FORM: Record<string, string> = { ak_: 'ct_', ct_: 'ak_' };

// A contract's key is ct_ in txs but ak_ where it is an `address`, as in the
// owner and beneficiary that metaInfo() returns. A DAO set by a vote is
// stored only in that form.
const withBothForms = (ids: string[]): string[] => {
  const all = new Set(ids);
  for (const id of ids) {
    const other = OTHER_FORM[id.slice(0, 3)];
    if (other) all.add(other + id.slice(3));
  }
  return [...all];
};

export interface ShadowHit {
  sale_address: string;
  // The token is marked, so changed mode would re-read it.
  explained: boolean;
}

export interface HoldersSnapshot {
  holders_count: number;
  digest: string | null;
}

/**
 * Durable state of the daily token refresh: which tokens wait for a re-read,
 * and how far the touched-token scan has read the middleware.
 */
@Injectable()
export class TokenRefreshStateService {
  constructor(
    @InjectRepository(TokenRefreshMark)
    private readonly marksRepository: Repository<TokenRefreshMark>,
    @InjectRepository(TokenRefreshScan)
    private readonly scanRepository: Repository<TokenRefreshScan>,
    @InjectRepository(TokenRefreshShadowHit)
    private readonly shadowHitsRepository: Repository<TokenRefreshShadowHit>,
  ) {}

  /** Marks these tokens. Addresses without a token row are ignored. */
  mark(saleAddresses: string[]): Promise<number> {
    if (!saleAddresses.length) {
      return Promise.resolve(0);
    }
    return this.insertMarks(
      'SELECT sale_address FROM token WHERE sale_address = ANY($1::text[])',
      [saleAddresses],
    );
  }

  /**
   * Marks every token whose sale, token, DAO, owner or beneficiary address is
   * one of `addresses`, in its ak_ or ct_ form.
   */
  markTouched(addresses: string[]): Promise<number> {
    if (!addresses.length) {
      return Promise.resolve(0);
    }
    // Not ORs: PostgreSQL 14.1 hashes only the first `= ANY`, so the rest scan
    // the array per row. Not UNION ALL: ON CONFLICT fails on a token twice.
    return this.insertMarks(
      `SELECT sale_address FROM token WHERE sale_address = ANY($1::text[])
       UNION SELECT sale_address FROM token WHERE address = ANY($1::text[])
       UNION SELECT sale_address FROM token WHERE dao_address = ANY($1::text[])
       UNION SELECT sale_address FROM token WHERE owner_address = ANY($1::text[])
       UNION SELECT sale_address FROM token WHERE beneficiary_address = ANY($1::text[])`,
      [withBothForms(addresses)],
    );
  }

  markAll(): Promise<number> {
    return this.insertMarks('SELECT sale_address FROM token', []);
  }

  /**
   * Marks the tokens in slice `slice` (0-based) of `slices`. Every token is in
   * exactly one slice, by a hash of its sale address.
   */
  markSlice(slice: number, slices: number): Promise<number> {
    return this.insertMarks(
      `SELECT sale_address FROM token
       WHERE mod(hashtext(sale_address)::bigint + 2147483648, $2) = $1`,
      [slice, slices],
    );
  }

  private async insertMarks(
    select: string,
    params: unknown[],
  ): Promise<number> {
    const [row] = await this.marksRepository.query(
      `WITH marked AS (
         INSERT INTO token_refresh_mark (sale_address)
         ${select}
         ON CONFLICT (sale_address)
         DO UPDATE SET version = DEFAULT, marked_at = DEFAULT
         RETURNING 1
       )
       SELECT count(*)::int AS count FROM marked`,
      params,
    );
    return row?.count ?? 0;
  }

  async markVersion(saleAddress: string): Promise<string | null> {
    const mark = await this.marksRepository.findOne({
      where: { sale_address: saleAddress },
      select: { sale_address: true, version: true },
    });
    return mark?.version ?? null;
  }

  /** Removes the mark only if nothing marked the token again since `version`. */
  async clearMark(saleAddress: string, version: string): Promise<boolean> {
    // The DB config drops null and undefined from where clauses, which would
    // delete the mark whatever its version.
    if (!version) {
      return false;
    }
    const result = await this.marksRepository.delete({
      sale_address: saleAddress,
      version,
    });
    return !!result.affected;
  }

  countMarks(): Promise<number> {
    return this.marksRepository.count();
  }

  async markedSaleAddresses(): Promise<string[]> {
    const rows: { sale_address: string }[] = await this.marksRepository.query(
      'SELECT sale_address FROM token_refresh_mark ORDER BY marked_at, sale_address',
    );
    return rows.map((row) => row.sale_address);
  }

  async scannedHeight(): Promise<number | null> {
    const scan = await this.scanRepository.findOneBy({ id: SCAN_ID });
    return scan?.scanned_height ?? null;
  }

  async setScannedHeight(height: number): Promise<void> {
    await this.scanRepository.upsert(
      { id: SCAN_ID, scanned_height: height, updated_at: new Date() },
      { conflictPaths: ['id'] },
    );
  }

  async clearScannedHeight(): Promise<void> {
    await this.scanRepository.delete({ id: SCAN_ID });
  }

  /** Keeps a shadow alarm until a scan explains it. Unknown tokens are ignored. */
  async recordShadowHit(saleAddress: string): Promise<void> {
    await this.shadowHitsRepository.query(
      `INSERT INTO token_refresh_shadow_hit (sale_address)
       SELECT sale_address FROM token WHERE sale_address = $1
       ON CONFLICT (sale_address) DO NOTHING`,
      [saleAddress],
    );
  }

  async clearShadowHits(): Promise<void> {
    await this.shadowHitsRepository.query(
      'DELETE FROM token_refresh_shadow_hit',
    );
  }

  /** Removes and returns the shadow alarms recorded before `before`. */
  takeShadowHits(before: Date): Promise<ShadowHit[]> {
    return this.shadowHitsRepository.query(
      `WITH taken AS (
         DELETE FROM token_refresh_shadow_hit
         WHERE hit_at < $1
         RETURNING sale_address
       )
       SELECT taken.sale_address,
              EXISTS (
                SELECT 1 FROM token_refresh_mark m
                WHERE m.sale_address = taken.sale_address
              ) AS explained
       FROM taken
       ORDER BY taken.sale_address`,
      [before],
    );
  }

  /** The token's stored holder set, reduced to a count and a digest. */
  async holdersSnapshot(saleAddress: string): Promise<HoldersSnapshot | null> {
    const [row] = await this.marksRepository.query(
      `SELECT t.holders_count,
              (SELECT md5(string_agg(h.id || '=' || h.balance::text, ',' ORDER BY h.id))
               FROM token_holder h
               WHERE h.aex9_address = t.address) AS digest
       FROM token t
       WHERE t.sale_address = $1`,
      [saleAddress],
    );
    return row
      ? { holders_count: Number(row.holders_count), digest: row.digest }
      : null;
  }
}
