import { MigrationInterface, QueryRunner } from 'typeorm';
import { Articles1797840000000 } from './1797840000000-Articles';

/**
 * Articles moved to IPFS and the chain: the text is a pinned document and the
 * article is a Tipping post carrying its reference, read from the existing
 * `posts` index. The tables of the earlier database version, and the rows
 * written to them, are dropped. Safe to run whether or not they exist.
 */
export class DropArticleTables1797926400000 implements MigrationInterface {
  name = 'DropArticleTables1797926400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "article_auth"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "articles"`);
  }

  /** Recreates the empty tables; dropped rows do not come back. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await new Articles1797840000000().up(queryRunner);
  }
}
