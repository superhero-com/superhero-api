import { MigrationInterface, QueryRunner } from 'typeorm';

export class TokenHolderTradeVersion1718900000053 implements MigrationInterface {
  name = 'TokenHolderTradeVersion1718900000053';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "token" ADD COLUMN IF NOT EXISTS "holder_trade_version" bigint NOT NULL DEFAULT 0',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "token" DROP COLUMN IF EXISTS "holder_trade_version"',
    );
  }
}
