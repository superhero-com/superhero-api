import { MigrationInterface, QueryRunner } from 'typeorm';

export class TgrRoomRetiredPubkey1718900000045 implements MigrationInterface {
  name = 'TgrRoomRetiredPubkey1718900000045';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "room_retired_pubkey" ("sale_address" character varying NOT NULL, "pubkey" character varying NOT NULL, "member_address" character varying NOT NULL, "retire_count" integer NOT NULL DEFAULT 1, "retired_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_room_retired_pubkey" PRIMARY KEY ("sale_address", "pubkey"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "room_retired_pubkey"`);
  }
}
