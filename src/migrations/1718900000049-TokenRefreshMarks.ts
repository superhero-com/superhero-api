import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * State of the touched-only daily token refresh. Every mode uses
 * token_refresh_mark (failed reads mark, clean pulls clear), so it must exist
 * before the code runs. Nothing else depends on these tables, so rolling back
 * is a code revert.
 */
export class TokenRefreshMarks1718900000049 implements MigrationInterface {
  name = 'TokenRefreshMarks1718900000049';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "token_refresh_mark" ("sale_address" character varying NOT NULL, "version" BIGSERIAL NOT NULL, "marked_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_48e4eb11d55ff5bf010d3085684" PRIMARY KEY ("sale_address"), CONSTRAINT "FK_48e4eb11d55ff5bf010d3085684" FOREIGN KEY ("sale_address") REFERENCES "token"("sale_address") ON DELETE CASCADE ON UPDATE NO ACTION)`,
    );
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "token_refresh_scan" ("id" character varying NOT NULL, "scanned_height" integer NOT NULL, "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_ff8dba815f7daf806677631ef98" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "token_refresh_shadow_hit" ("sale_address" character varying NOT NULL, "hit_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_98b6e01509224278ab5fab4ba7b" PRIMARY KEY ("sale_address"), CONSTRAINT "FK_98b6e01509224278ab5fab4ba7b" FOREIGN KEY ("sale_address") REFERENCES "token"("sale_address") ON DELETE CASCADE ON UPDATE NO ACTION)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "token_refresh_shadow_hit"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "token_refresh_scan"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "token_refresh_mark"`);
  }
}
