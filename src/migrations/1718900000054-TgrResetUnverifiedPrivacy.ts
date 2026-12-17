import { MigrationInterface, QueryRunner } from 'typeorm';

export class TgrResetUnverifiedPrivacy1718900000054 implements MigrationInterface {
  name = 'TgrResetUnverifiedPrivacy1718900000054';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Older factory invocation errors could be recorded as public defaults, and
    // the indexer never replays a management change made while it was stopped.
    await queryRunner.query(`
      UPDATE "community_room"
      SET "state_synced_at" = NULL
      WHERE NOT "deleted"
        AND "state_synced_at" IS NOT NULL
    `);
  }

  public async down(): Promise<void> {
    // The previous timestamps could not establish room policy.
  }
}
