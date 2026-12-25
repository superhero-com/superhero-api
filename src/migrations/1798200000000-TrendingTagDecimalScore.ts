import { MigrationInterface, QueryRunner } from 'typeorm';

/** Providers send decimal scores, and the API promises them as sent. */
export class TrendingTagDecimalScore1798200000000 implements MigrationInterface {
  name = 'TrendingTagDecimalScore1798200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "trending_tags" ALTER COLUMN "score" TYPE double precision`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "trending_tags" ALTER COLUMN "score" TYPE integer`,
    );
  }
}
