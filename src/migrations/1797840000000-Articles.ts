import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Articles: long-form posts written on superhero.com, plus the short wallet
 * sign-in that guards writing them.
 *
 * Purely additive: two new tables and their indexes. Nothing existing is
 * altered, and nothing already running reads or writes these tables.
 * `IF NOT EXISTS` throughout because dev environments that boot with
 * `DB_SYNC=true` may already have created them from the entities.
 *
 * The timestamp sits after every migration on `develop` too, so the file
 * keeps its place when `main` and `develop` meet.
 */
export class Articles1797840000000 implements MigrationInterface {
  name = 'Articles1797840000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "articles" (
         "id" character varying(64) NOT NULL,
         "author_address" character varying(64) NOT NULL,
         "title" character varying(160) NOT NULL,
         "body" text NOT NULL,
         "excerpt" text NOT NULL,
         "cover_url" text,
         "status" character varying(16) NOT NULL DEFAULT 'draft',
         "post_id" character varying(32),
         "language" character varying(16),
         "reading_minutes" integer NOT NULL DEFAULT 1,
         "published_at" TIMESTAMP WITH TIME ZONE,
         "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
         "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
         CONSTRAINT "pk_articles" PRIMARY KEY ("id"),
         CONSTRAINT "chk_articles_status"
           CHECK ("status" IN ('draft', 'published', 'hidden'))
       )`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_articles_status_published_at_id"
         ON "articles" ("status", "published_at", "id")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_articles_author_address_created_at"
         ON "articles" ("author_address", "created_at")`,
    );

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "article_auth" (
         "id" character varying(64) NOT NULL,
         "kind" character varying(16) NOT NULL,
         "address" character varying(64) NOT NULL,
         "message" text,
         "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
         "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
         CONSTRAINT "pk_article_auth" PRIMARY KEY ("id")
       )`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_article_auth_expires_at"
         ON "article_auth" ("expires_at")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "article_auth"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "articles"`);
  }
}
