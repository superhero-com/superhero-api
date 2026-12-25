import { MigrationInterface, QueryRunner } from 'typeorm';

export class ProfileAndPostMediaScreening1798286400000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    // A stored IPFS object is not necessarily cleared for public delivery.
    await runner.query(`
      ALTER TABLE profile_media_assets
        ADD COLUMN screen_policy text,
        ADD COLUMN screen_status text CHECK(screen_status IN ('no_flags','review','blocked')),
        ADD COLUMN screen_after timestamptz,
        ADD COLUMN screen_lease uuid;
      CREATE INDEX profile_media_screen_queue ON profile_media_assets
        (scope, screen_after NULLS FIRST, created_at DESC)
        WHERE ready AND cleanup_requested_at IS NULL AND deleted_at IS NULL
          AND (screen_policy IS DISTINCT FROM 'still-image-v1' OR screen_status IS NULL);
    `);
  }

  async down(runner: QueryRunner) {
    await runner.query(`
      DROP INDEX profile_media_screen_queue;
      ALTER TABLE profile_media_assets DROP COLUMN screen_policy, DROP COLUMN screen_status,
        DROP COLUMN screen_after, DROP COLUMN screen_lease;
    `);
  }
}
