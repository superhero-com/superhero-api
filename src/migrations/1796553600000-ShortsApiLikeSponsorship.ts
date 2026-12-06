import { QueryRunner } from 'typeorm';
import { FeatureMigration } from './support/feature-migration';

/** API-owned sponsorship shares the existing journal, never a media database login. */
export class ShortsApiLikeSponsorship1796553600000 extends FeatureMigration {
  readonly steps = {
    ShortsApiLikeSponsorship: {
      async up(db: QueryRunner) {
        const [{ schema }] = await db.query(
          'SELECT current_schema() AS schema',
        );
        const s = `"${String(schema).replaceAll('"', '""')}"`;
        const literal = "'" + String(schema).replaceAll("'", "''") + "'";
        await db.query(`ALTER TABLE ${s}.shorts_like_sponsor_accounts
          DROP CONSTRAINT shorts_like_sponsor_accounts_network_check,
          ADD CONSTRAINT shorts_like_sponsor_accounts_network_check CHECK(network IN ('ae_uat','ae_mainnet'))`);
        await db.query(`CREATE FUNCTION ${s}.shorts_api_like_sponsor_authorized(login name)
          RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
          SET search_path=pg_catalog,pg_temp AS $authority$
          SELECT pg_catalog.has_table_privilege(login,'${s}.shorts_runtime','SELECT')
            AND pg_catalog.has_table_privilege(login,'${s}.shorts_runtime','UPDATE')
            AND NOT EXISTS (
              SELECT FROM (VALUES ('shorts_like_sponsor_accounts'),('shorts_like_sponsor_deployments'),
                ('shorts_like_sponsorship_jobs')) AS tables(name)
              CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE')) AS permissions(name)
              WHERE NOT pg_catalog.has_table_privilege(login,
                format('%I.%I',${literal},tables.name),permissions.name))
          $authority$`);
        const [{ definition }] = await db.query(
          "SELECT pg_get_functiondef('shorts_like_sponsorship(text,jsonb)'::regprocedure) AS definition",
        );
        const start =
          'SELECT * INTO login FROM pg_catalog.pg_roles WHERE rolname=session_user;';
        const end = `SELECT * INTO binding FROM ${s}.shorts_like_sponsor_deployments`;
        const cap =
          "OR (payload->>'cost')::numeric > (account.policy->>'maxTransactionCost')::numeric";
        const budgetStart = 'SELECT coalesce(sum(prepared_cost),0) INTO spent';
        const budgetEnd = `UPDATE ${s}.shorts_like_sponsorship_jobs SET prepared_outer=`;
        for (const marker of [start, end, cap, budgetStart, budgetEnd]) {
          if (definition.split(marker).length !== 2)
            throw new Error('Unexpected sponsorship migration predecessor');
        }
        const previous = definition.slice(
          definition.indexOf(start),
          definition.indexOf(end),
        );
        const budget = definition.slice(
          definition.indexOf(budgetStart),
          definition.indexOf(budgetEnd),
        );
        const authority = `${start}
          IF current_user<>session_user OR NOT ${s}.shorts_api_like_sponsor_authorized(session_user) THEN
            RAISE EXCEPTION 'API sponsorship authority required' USING ERRCODE='SH401';
          END IF;
          principal.kind=CASE WHEN action IN ('verify','enqueue','status') THEN 'api' ELSE 'signer' END;
          principal.role_oid=login.oid; principal.role_name=session_user;
          principal.network=payload->>'network'; principal.contract=payload->>'contract';
          `;
        const updated = definition
          .replace(previous, authority)
          .replaceAll(
            'shorts_like_sponsorship(',
            'shorts_api_like_sponsorship(',
          )
          .replace('SECURITY DEFINER', 'SECURITY INVOKER')
          .replace(cap, '')
          .replace(budget, '')
          .replace(
            "'kind',principal.kind,'paused'",
            "'apiSponsorVersion',1,'kind',principal.kind,'paused'",
          )
          .replace(
            'IF account.paused OR (account.quarantined',
            "IF account.paused OR (payload->>'admissionEnabled' IS DISTINCT FROM 'true' AND payload->>'recovery' IS DISTINCT FROM 'true') OR (account.quarantined",
          );
        await db.query(updated);
        await db.query(definition.replace(cap, '').replace(budget, ''));
        await db.query(
          `GRANT EXECUTE ON FUNCTION ${s}.shorts_api_like_sponsorship(text,jsonb) TO PUBLIC`,
        );
        // Costs and signatures stay in the journal. Only the retired policy fields change.
        await db.query(`UPDATE ${s}.shorts_like_sponsor_accounts
          SET policy=policy-'maxTransactionCost'-'rollingCostLimit'`);
      },
      async down() {
        throw new Error(
          'Preserve sponsorship signatures and nonce history; replace forward',
        );
      },
    },
  };
}
