import { QueryRunner } from 'typeorm';
import { FeatureMigration } from './support/feature-migration';

/** Approval for restricted delivery is tied to the current scan and original.
 * Keep publication signatures, role grants and storage retention unchanged.
 */
export class ShortsViewerPolicy1798290000000 extends FeatureMigration {
  readonly steps = {
    // A scanner flag is evidence. Only the API can approve the exact original.
    // This changes future worker completions and leaves previous decisions intact.
    ShortsViewerIngestion: {
      async up(db: QueryRunner) {
        const [{ schema }] = await db.query(
          'SELECT current_schema() AS schema',
        );
        const s = '"' + String(schema).replaceAll('"', '""') + '"';
        const legacy =
          "CASE WHEN output->'safety'->>'status'='blocked' THEN 'rejected' ELSE 'pending' END";
        for (const name of ['shorts_media_worker', 'shorts_api_coordinator']) {
          const [{ definition }] = await db.query(
            'SELECT pg_get_functiondef($1::regprocedure) AS definition',
            [`${s}.${name}(text,jsonb)`],
          );
          if (definition.split(legacy).length !== 2)
            throw new Error('Unexpected Shorts worker moderation policy');
          await db.query(definition.replace(legacy, "'pending'"));
        }
      },
      async down() {
        throw new Error(
          'Preserve completed ingestion decisions. Replace forward.',
        );
      },
    },
    ShortsViewerPolicy: {
      async up(db: QueryRunner) {
        const [{ schema }] = await db.query(
          'SELECT current_schema() AS schema',
        );
        const s = '"' + String(schema).replaceAll('"', '""') + '"';
        const approved = (row: string) => `(
          ${row}#>>'{safety,status}' IN ('blocked','review')
          AND ${row}#>>'{automaticApproval,policy}'='nsfw-viewer-v1'
          AND length(${row}#>>'{safety,evidenceHash}')>0
          AND ${row}#>>'{automaticApproval,evidenceHash}'=${row}#>>'{safety,evidenceHash}'
          AND ${row}#>>'{automaticApproval,sourceSha256}'=${row}#>>'{original,sha256}'
          AND ${row}#>>'{safety,sourceSha256}'=${row}#>>'{original,sha256}'
        )`;
        const extend = async (
          signature: string,
          row: string,
          condition: string,
          count: number,
        ) => {
          const [{ definition }] = await db.query(
            'SELECT pg_get_functiondef($1::regprocedure) AS definition',
            [`${s}.${signature}`],
          );
          if (definition.split(condition).length !== count + 1)
            throw new Error('Unexpected Shorts approval policy');
          let next = definition.replaceAll(
            condition,
            `(${condition} OR ${approved(row)})`,
          );
          if (signature === 'shorts_delivery_selection_guard()') {
            const gate =
              "candidate#>>'{safety,status}' IS DISTINCT FROM 'no_flags'";
            if (next.split(gate).length !== 2)
              throw new Error('Unexpected delivery policy');
            next = next.replace(
              gate,
              `(${gate} AND NOT coalesce(
              original#>>'{safety,status}' IN ('review','blocked') AND
              candidate#>>'{safety,status}' IN ('review','blocked'), false))`,
            );
          }
          await db.query(next);
        };
        await extend(
          'shorts_publication(text,jsonb)',
          'record',
          "record->'safety'->>'status'='no_flags'",
          3,
        );
        await extend(
          'shorts_delivery_selection_guard()',
          'original',
          "original#>>'{safety,status}'='no_flags'",
          1,
        );
        await extend(
          'shorts_admin_set_hidden(text,text,text,boolean,text,text,bigint)',
          'item.body',
          "item.body->'safety'->>'status'='no_flags'",
          1,
        );
        await db.query(`CREATE OR REPLACE VIEW ${s}.shorts_admin_content AS
          SELECT network,contract,id,creator,created_at,revision,
            body->>'title' AS title,body->>'description' AS description,
            coalesce(body->>'reviewedTopic',body->>'topic') AS topic,
            body->>'cid' AS cid,body->>'bytes' AS bytes,body->>'duration' AS duration,
            coalesce(body->>'publication','draft') AS publication,
            body->>'moderation' AS moderation,body->'safety'->>'status' AS safety_status,
            body->>'reviewReason' AS review_reason,
            coalesce(body->'reviewHistory','[]'::jsonb) AS review_history,
            coalesce(body->'visibilityHistory','[]'::jsonb) AS visibility_history,
            coalesce(body->'adminHidden'='true'::jsonb,false) AS is_hidden,
            coalesce(body->>'publication'<>'withdrawn',true)
              AND body->>'moderation'='approved'
              AND coalesce(body->'safety'->>'status'='no_flags'
                OR ${approved('body')}
                OR (body->'safety'->>'status'='review'
                  AND length(body->'safety'->>'evidenceHash')>0
                  AND body->>'visualReviewHash'=body->'safety'->>'evidenceHash'),false) AS can_restore
          FROM ${s}.shorts_content`);
      },
      async down() {
        throw new Error(
          'Preserve existing publication and moderation decisions. Replace forward.',
        );
      },
    },
  };
}
