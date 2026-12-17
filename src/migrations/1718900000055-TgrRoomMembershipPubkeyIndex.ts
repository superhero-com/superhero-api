import { MigrationInterface, QueryRunner } from 'typeorm';

export class TgrRoomMembershipPubkeyIndex1718900000055 implements MigrationInterface {
  name = 'TgrRoomMembershipPubkeyIndex1718900000055';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Every publish of a grant, demotion or removal checks the member's row by pubkey.
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_room_membership_sale_pubkey" ON "room_membership" ("sale_address", "member_pubkey")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "public"."idx_room_membership_sale_pubkey"`,
    );
  }
}
