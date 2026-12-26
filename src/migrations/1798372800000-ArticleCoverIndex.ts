import { MigrationInterface, QueryRunner } from 'typeorm';

/** Keep missing image lookups off the full posts table. */
export class ArticleCoverIndex1798372800000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_POSTS_ARTICLE_COVER"
      ON posts (substring(CAST(media AS text) from '[[, ]"(ipfs:superhero:images:bafy[a-z2-7]{55})"'))
      WHERE CAST(media AS text) ~ '[[, ]"ipfs:superhero:articles:bafy[a-z2-7]+"'`);
  }

  async down(runner: QueryRunner) {
    await runner.query('DROP INDEX IF EXISTS "IDX_POSTS_ARTICLE_COVER"');
  }
}
