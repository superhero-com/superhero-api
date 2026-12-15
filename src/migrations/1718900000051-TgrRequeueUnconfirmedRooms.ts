import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The provisioning cron requests only rooms without a `room_id`, and the publish
 * worker drops a `9007` for a room that has one, so these rooms were never
 * created again. The creator check settles who owns each group.
 */
export class TgrRequeueUnconfirmedRooms1718900000051 implements MigrationInterface {
  name = 'TgrRequeueUnconfirmedRooms1718900000051';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "token" SET "room_id" = NULL, "has_nostr_room" = false
       WHERE "nostr_room_state" IN ('pending', 'failed') AND "room_id" IS NOT NULL`,
    );
  }

  public async down(): Promise<void> {
    // The cleared ids are not kept, and older code requests these rooms again too.
  }
}
