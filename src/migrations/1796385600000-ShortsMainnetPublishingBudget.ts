import { QueryRunner } from 'typeorm';
import { FeatureMigration } from './support/feature-migration';

/** Upgrade only the original bundled mainnet budget; retain every journal row. */
export class ShortsMainnetPublishingBudget1796385600000 extends FeatureMigration {
  readonly steps = {
    ShortsMainnetPublishingBudget: {
      async up(db: QueryRunner) {
        // Keep this historical identity and policy independent of future bundles.
        await db.query(
          `UPDATE shorts_publishing_accounts a
          SET policy=jsonb_set(a.policy,'{maxTransactionCost}','"3000000000000000"'::jsonb)
          WHERE a.network='ae_mainnet'
            AND a.operator=$1 AND a.policy=$4::jsonb
            AND EXISTS (SELECT FROM shorts_publishing_contracts c
              JOIN shorts_runtime r ON (r.network,r.contract,r.source_hash)=(c.network,c.contract,c.source_hash)
              WHERE c.network=a.network AND c.operator=a.operator
                AND c.contract=$2 AND c.source_hash=$3)
            AND NOT EXISTS (SELECT FROM shorts_publishing_contracts c
              WHERE c.network=a.network AND c.operator=a.operator
                AND (c.contract<>$2 OR c.source_hash<>$3))`,
          [
            'ak_Y9jeroijDae6iwP8Fk9AzzmuQXqVjhsYG9e8cHT1cQL8Yo4S1',
            'ct_2p59ch3gniUj5sYjVMuPJRAcGtZUGhagkGfpUfnrXGDeMAZkAx',
            '653ba0e3ef396d062390662bce939413d7200aa799814f299c3778f697ef8514',
            JSON.stringify({
              maxTransactionCost: '2000000000000000',
              rollingCostLimit: '10000000000000000',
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
          'Preserve publication journals and reconcile any budget change forward',
        );
      },
    },
  };
}
