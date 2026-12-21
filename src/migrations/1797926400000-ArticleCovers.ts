import { MigrationInterface, QueryRunner } from 'typeorm';

// Databases built only for the articles specs have no image catalog.
const hasCatalog = async (queryRunner: QueryRunner): Promise<boolean> =>
  (
    await queryRunner.query(
      `SELECT to_regclass('profile_media_assets') IS NOT NULL AS catalog`,
    )
  )[0].catalog;

// What the API checks before it keeps a cover: the writer's own live post image.
const writersCover = `m."address" = a."author_address" AND m."role" = 'post'
  AND m."ready" AND m."cleanup_requested_at" IS NULL AND m."deleted_at" IS NULL`;

/**
 * Which profile-media image each article uses as its cover. Image cleanup
 * keeps an image while a row here names it, so covers no longer need the
 * permanent retention of on-chain post attachments: a replaced, removed or
 * never-saved cover goes back to the 24-hour rule for unattached uploads.
 *
 * The backfill never clears the permanent retention covers already got,
 * because nothing records whether a post uses them too. Rolling back pins the
 * covers still in use the same way; see "Rolling back" in the articles README.
 */
export class ArticleCovers1797926400000 implements MigrationInterface {
  name = 'ArticleCovers1797926400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "article_covers" (
         "article_id" character varying(64) NOT NULL,
         "scope" text NOT NULL,
         "cid" character varying(100) NOT NULL,
         "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
         CONSTRAINT "pk_article_covers" PRIMARY KEY ("article_id"),
         CONSTRAINT "fk_article_covers_article" FOREIGN KEY ("article_id")
           REFERENCES "articles" ("id") ON DELETE CASCADE
       )`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_article_covers_scope_cid"
         ON "article_covers" ("scope", "cid")`,
    );
    if (!(await hasCatalog(queryRunner))) return;
    await queryRunner.query(
      `INSERT INTO "article_covers" ("article_id", "scope", "cid")
       SELECT DISTINCT ON (a."id") a."id", m."scope", m."cid"
         FROM "articles" a
         JOIN "profile_media_assets" m
           ON m."cid" = substring(a."cover_url" from '/images/(bafy[a-z2-7]{55})/(?:image|thumb)\\.webp$')
          AND ${writersCover}
        ORDER BY a."id", m."created_at" DESC
       ON CONFLICT ("article_id") DO NOTHING`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Older cleanup ignores this table and would delete every cover in use.
    if (await hasCatalog(queryRunner))
      await queryRunner.query(
        `UPDATE "profile_media_assets" AS m SET "last_linked_at" = now()
          WHERE m."last_linked_at" IS NULL
            AND EXISTS (SELECT 1 FROM "article_covers" c
                          JOIN "articles" a ON a."id" = c."article_id"
                         WHERE c."scope" = m."scope" AND c."cid" = m."cid"
                           AND ${writersCover})`,
      );
    await queryRunner.query(`DROP TABLE IF EXISTS "article_covers"`);
  }
}
