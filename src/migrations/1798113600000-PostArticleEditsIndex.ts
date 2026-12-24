import { MigrationInterface, QueryRunner } from 'typeorm';

export class PostArticleEditsIndex1798113600000 implements MigrationInterface {
  name = 'PostArticleEditsIndex1798113600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_POSTS_ARTICLE_EDITS" ON "posts" ("sender_address")
       WHERE CAST("media" AS text) ~ '[[, ]"article-edit:[0-9]+_v3"'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_POSTS_ARTICLE_EDITS"`);
  }
}
