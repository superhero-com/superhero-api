import { MigrationInterface, QueryRunner } from 'typeorm';

export class TgrTokenRoomBlocked1718900000050 implements MigrationInterface {
  name = 'TgrTokenRoomBlocked1718900000050';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."token_nostr_room_state_enum" ADD VALUE IF NOT EXISTS 'blocked'`,
    );
  }

  // Older code re-requests a `failed` room and adopts the group on "already
  // exists", but never re-requests a `deleted` one. The enum value stays:
  // Postgres can only drop it by rewriting `token` under an exclusive lock.
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "token" SET "nostr_room_state" = 'deleted' WHERE "nostr_room_state" = 'blocked'`,
    );
  }
}
