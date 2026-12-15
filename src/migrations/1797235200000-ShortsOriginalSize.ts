import { QueryRunner } from 'typeorm';
import { FeatureMigration } from './support/feature-migration';

/** Keep admission, persisted references and worker validation in one transaction.
 * Existing sessions retain their individual acceptedMaxBytes. */
export class ShortsOriginalSize1797235200000 extends FeatureMigration {
  readonly steps = {
    ShortsOriginalSize: {
      async up(db: QueryRunner) {
        const change = async (
          signature: string,
          replacements: [string, string][],
        ) => {
          const [{ definition }] = await db.query(
            'SELECT pg_get_functiondef($1::regprocedure) AS definition',
            [signature],
          );
          let sql = definition;
          for (const [from, to] of replacements) {
            if (sql.split(from).length !== 2)
              throw new Error(
                `Unexpected Shorts function definition for ${signature}`,
              );
            sql = sql.replace(from, to);
          }
          await db.query(sql);
        };
        // Older workers must never lease inputs outside their advertised range.
        for (const name of ['shorts_media_worker', 'shorts_api_coordinator']) {
          await change(`${name}(text,jsonb)`, [
            [
              "WHEN payload->'maxSourceBytes'='100000000'::jsonb THEN 100000000",
              "WHEN payload->'maxSourceBytes'='300000000'::jsonb THEN 300000000 WHEN payload->'maxSourceBytes'='100000000'::jsonb THEN 100000000",
            ],
            [
              "(output->>'bytes')::numeric NOT BETWEEN 1 AND 100000000",
              "(output->>'bytes')::numeric NOT BETWEEN 1 AND 300000000",
            ],
          ]);
        }
        for (const name of [
          'shorts_publication',
          'shorts_api_publication',
          'shorts_http_publication',
        ]) {
          await change(`${name}(text,jsonb)`, [
            [
              "(record->>'bytes')::bigint>100000000",
              "(record->>'bytes')::bigint>300000000",
            ],
          ]);
        }
        await change('shorts_validate_original(jsonb)', [
          [
            "(content->>'bytes')::numeric NOT BETWEEN 1 AND 100000000",
            "(content->>'bytes')::numeric NOT BETWEEN 1 AND 300000000",
          ],
        ]);
        await change('shorts_private_input_snapshot(text,text,text,text)', [
          [
            "(job.input->>'bytes')::bigint AND 100000000",
            "(job.input->>'bytes')::bigint AND 300000000",
          ],
        ]);
        const reference: [string, string] = [
          "(ref->>'bytes')::bigint>100000000",
          "(ref->>'bytes')::bigint>300000000",
        ];
        await change('shorts_private_input_retirement_guard()', [reference]);
        await change(
          'shorts_accepted_source_refs(text,text,text,text,jsonb,text)',
          [
            [
              "'original-h264-v1' THEN 100000000",
              "'original-h264-v1' THEN 300000000",
            ],
            [
              'octet_length(manifest) NOT BETWEEN 1 AND 98304',
              'octet_length(manifest) NOT BETWEEN 1 AND 294912',
            ],
            reference,
          ],
        );

        // 287 one-MiB parts (numbered 0 through 286). The saved manifest and
        // direct-part map also include each object's key and checksum.
        const limits = [
          ['shorts_upload_parts', 'part_check', 'part BETWEEN 0 AND 286'],
          [
            'shorts_upload_sessions',
            'direct_parts_check',
            "jsonb_typeof(direct_parts)='object' AND octet_length(direct_parts::text)<=393216",
          ],
          [
            'shorts_delivery_staging',
            'manifest_check',
            'octet_length(manifest) BETWEEN 1 AND 294912',
          ],
          [
            'shorts_ingestion',
            'source_manifest_check',
            'source_manifest IS NULL OR octet_length(source_manifest) BETWEEN 1 AND 294912',
          ],
          [
            'shorts_private_input_retirements',
            'source_manifest_check',
            'octet_length(source_manifest) BETWEEN 1 AND 294912',
          ],
          [
            'shorts_upload_admission',
            'bytes_check',
            'bytes BETWEEN 1 AND 300000000',
          ],
          [
            'shorts_private_input_barriers',
            'bytes_check',
            'bytes BETWEEN 1 AND 300000000',
          ],
          [
            'shorts_private_version_cleanup',
            'bytes_check',
            'bytes BETWEEN 1 AND 300000000',
          ],
          [
            'shorts_storage_references',
            'file_bytes',
            'bytes BETWEEN 1 AND 300000000',
          ],
        ];
        for (const [table, suffix, condition] of limits) {
          await db.query(`ALTER TABLE ${table} DROP CONSTRAINT ${table}_${suffix},
            ADD CONSTRAINT ${table}_${suffix} CHECK (${condition})`);
        }
      },
      async down() {
        throw new Error(
          'Preserve accepted originals and reconcile size changes forward',
        );
      },
    },
  };
}
