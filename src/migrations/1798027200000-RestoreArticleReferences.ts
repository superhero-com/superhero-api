import { MigrationInterface, QueryRunner } from 'typeorm';

// Fixed here: a migration must not change when the parser does.
const REFERENCE = '^ipfs:superhero:articles:bafy[a-z2-7]{55}$';
const EDIT = '^article-edit:[0-9]{1,20}_v3$';
const MAX_MEDIA = 5;

/**
 * The previous release dropped article references from `posts.media`, and a
 * stored post is never parsed again. `tx_args` still has them.
 */
export class RestoreArticleReferences1798027200000 implements MigrationInterface {
  name = 'RestoreArticleReferences1798027200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Reading json text that holds \u0000 or half a surrogate pair throws, and
    // a failed migration keeps the API from starting, so those posts are left.
    // Typed backslashes go first: `C:\udemy` only looks like such an escape.
    await queryRunner.query(
      `WITH candidate AS MATERIALIZED (
        SELECT id, media::jsonb AS media, tx_args #> '{1,value}' AS args
        FROM posts
        WHERE (tx_args::text LIKE '%ipfs:superhero:articles:%'
            OR tx_args::text LIKE '%article-edit:%')
          AND replace(tx_args::text, '\\\\', '') !~ '\\\\u(0000|[dD][89a-fA-F])'
      ), restored AS (
        SELECT c.id, c.media AS stored, (
          SELECT json_agg(kept.value ORDER BY kept.n) FROM (
            SELECT e.item->>'value' AS value, e.n
            FROM json_array_elements(
              CASE WHEN json_typeof(c.args) = 'array' THEN c.args ELSE '[]'::json END
            ) WITH ORDINALITY e(item, n)
            WHERE json_typeof(e.item) = 'object'
              AND json_typeof(e.item->'value') = 'string'
              AND (e.item->>'value' ~ $1 OR e.item->>'value' ~ $2
                OR c.media ? (e.item->>'value'))
            ORDER BY e.n LIMIT ${MAX_MEDIA}
          ) kept
        ) AS media
        FROM candidate c
      )
      UPDATE posts p SET media = r.media FROM restored r
      WHERE p.id = r.id AND r.media IS NOT NULL
        AND r.media::jsonb IS DISTINCT FROM r.stored`,
      [REFERENCE, EDIT],
    );
  }

  /** Kept: these are the values the chain holds. */
  public async down(): Promise<void> {}
}
