import { QueryRunner } from 'typeorm';
import { FeatureMigration } from './support/feature-migration';

/** Upgrade the former bundled policy without resetting publication journals. */
export class ShortsImmediatePublication1796601600000 extends FeatureMigration {
  readonly steps = {
    ShortsImmediatePublication: {
      async up(db: QueryRunner) {
        const [{ schema }] = await db.query(
          'SELECT current_schema() AS schema',
        );
        const s = `"${String(schema).replaceAll('"', '""')}"`;
        // Match only the previous default; preserve explicitly customized policies.
        await db.query(
          `UPDATE ${s}.shorts_publishing_accounts
          SET policy=jsonb_set(policy,'{confirmations}','0'::jsonb)
          WHERE policy=$1::jsonb`,
          [
            JSON.stringify({
              maxPending: 8,
              maxCreatorPending: 2,
              leaseMs: 120000,
              maxTtlBlocks: 30,
              confirmations: 3,
            }),
          ],
        );
      },
      async down() {
        throw new Error(
          'Preserve publication journals and reconcile policy changes forward',
        );
      },
    },
  };
}
