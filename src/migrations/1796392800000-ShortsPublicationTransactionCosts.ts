import { QueryRunner } from 'typeorm';
import { FeatureMigration } from './support/feature-migration';

/** Retire configured fee caps while preserving signed bytes and cost accounting. */
export class ShortsPublicationTransactionCosts1796392800000 extends FeatureMigration {
  readonly steps = {
    ShortsPublicationTransactionCosts: {
      async up(db: QueryRunner) {
        const [{ schema }] = await db.query(
          'SELECT current_schema() AS schema',
        );
        const s = `"${String(schema).replaceAll('"', '""')}"`;
        for (const name of [
          'shorts_publication',
          'shorts_api_publication',
          'shorts_http_publication',
        ]) {
          const [{ definition }] = await db.query(
            'SELECT pg_get_functiondef($1::regprocedure) AS definition',
            [`${s}.${name}(text,jsonb)`],
          );
          const transactionCap =
            "\n          OR cost>(account.policy->>'maxTransactionCost')::numeric";
          const rollingCap =
            "IF reserved+cost>(account.policy->>'rollingCostLimit')::numeric THEN RAISE EXCEPTION 'Publication spending limit' USING ERRCODE='SH503'; END IF;";
          const reservation = `budget_since=clock_timestamp()-interval '24 hours';
        SELECT coalesce(sum(reserved_cost),0) INTO reserved FROM ${s}.shorts_publication_jobs
          WHERE network=binding.network AND operator=binding.operator AND (signed_at>budget_since OR status='signed');`;
          if (
            [transactionCap, rollingCap, reservation].some(
              (part) => definition.split(part).length !== 2,
            )
          )
            throw new Error(
              'Unexpected publication cost migration predecessor',
            );
          // CREATE OR REPLACE preserves function ownership, grants and identity.
          await db.query(
            definition
              .replace(transactionCap, '')
              .replace(rollingCap, '')
              .replace(reservation, ''),
          );
        }
        await db.query(`UPDATE ${s}.shorts_publishing_accounts
          SET policy=policy-'maxTransactionCost'-'rollingCostLimit'
          WHERE policy ?| ARRAY['maxTransactionCost','rollingCostLimit']`);
      },
      async down() {
        throw new Error(
          'Preserve publication journals and reconcile policy changes forward',
        );
      },
    },
  };
}
