import { MigrationInterface, QueryRunner } from 'typeorm';

export class ProfileAndPostMediaPreferences1798376400000 implements MigrationInterface {
  async up(db: QueryRunner) {
    // Temporary viewing sessions from older clients never imply permanent consent.
    await db.query(`CREATE TABLE profile_media_preferences (
      scope text NOT NULL,
      address varchar(100) NOT NULL,
      show_nsfw boolean NOT NULL DEFAULT false,
      PRIMARY KEY (scope, address)
    )`);
  }

  async down(db: QueryRunner) {
    await db.query('DROP TABLE profile_media_preferences');
  }
}
