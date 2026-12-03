import { QueryRunner } from 'typeorm';
import { FeatureMigration } from './support/feature-migration';

/** Keep signer enrollment restricted; API requests use existing API authority. */
export class ShortsMainnetPublishing1796328000000 extends FeatureMigration {
  readonly steps = {
    ShortsMainnetPublishing: {
      async up(db: QueryRunner) {
        const [{ schema }] = await db.query(
          'SELECT current_schema() AS schema',
        );
        const s = `"${String(schema).replaceAll('"', '""')}"`;
        const literal = "'" + String(schema).replaceAll("'", "''") + "'";
        await db.query(`ALTER TABLE ${s}.shorts_publisher_principals
          DROP CONSTRAINT shorts_publisher_principals_network_check,
          ADD CONSTRAINT shorts_publisher_principals_network_check CHECK(network IN ('ae_uat','ae_mainnet'))`);
        await db.query(`CREATE FUNCTION ${s}.shorts_api_publication_authorized(login name)
          RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
          SET search_path=pg_catalog,pg_temp AS $authority$
          SELECT pg_catalog.has_table_privilege(login,'${s}.shorts_runtime','SELECT')
            AND pg_catalog.has_table_privilege(login,'${s}.shorts_runtime','UPDATE')
            AND pg_catalog.has_table_privilege(login,'${s}.shorts_content','SELECT')
            AND pg_catalog.has_table_privilege(login,'${s}.shorts_content','UPDATE')
            AND NOT EXISTS (
              SELECT FROM (VALUES ('shorts_publishing_accounts'),('shorts_publishing_contracts'),
                ('shorts_publication_jobs')) AS tables(name)
              CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE')) AS permissions(name)
              WHERE NOT pg_catalog.has_table_privilege(login,
                format('%I.%I',${literal},tables.name),permissions.name))
          $authority$`);
        const [{ definition: predecessor }] = await db.query(
          "SELECT pg_get_functiondef('shorts_publication(text,jsonb)'::regprocedure) AS definition",
        );
        const marker = "'preparationCapacityVersion',1";
        if (predecessor.split(marker).length !== 2)
          throw new Error('Unexpected publisher readiness predecessor');
        const definition = predecessor.replace(
          marker,
          marker + ",'paused',account.paused,'mainnetPublishingVersion',1",
        );
        await db.query(definition);
        const start =
          'SELECT * INTO login FROM pg_catalog.pg_roles WHERE rolname=session_user;';
        const end = `SELECT * INTO binding FROM ${s}.shorts_publishing_contracts`;
        if (
          definition.split(start).length !== 2 ||
          definition.split(end).length !== 2 ||
          !definition.includes("'preparationCapacityVersion',1") ||
          !definition.includes("action='expire'")
        )
          throw new Error(
            'Unexpected mainnet publication migration predecessor',
          );
        const authority = `SELECT * INTO login FROM pg_catalog.pg_roles WHERE rolname=session_user;
          IF current_user<>session_user OR NOT ${s}.shorts_api_publication_authorized(session_user)
            OR action NOT IN ('verify','enqueue','status','capacity') THEN
            RAISE EXCEPTION 'API publication authority required' USING ERRCODE='SH401';
          END IF;
          principal.kind='api'; principal.role_oid=login.oid; principal.role_name=session_user;
          principal.network=payload->>'network'; principal.contract=payload->>'contract';
          `;
        const oldAuthority = definition.slice(
          definition.indexOf(start),
          definition.indexOf(end),
        );
        const updated = definition
          .replace(oldAuthority, authority)
          .replaceAll('shorts_publication(', 'shorts_api_publication(')
          .replace('SECURITY DEFINER', 'SECURITY INVOKER');
        await db.query(updated);
        await db.query(
          `GRANT EXECUTE ON FUNCTION ${s}.shorts_api_publication(text,jsonb) TO PUBLIC`,
        );
      },
      async down() {
        throw new Error(
          'Preserve mainnet publication bindings and signed journals; replace forward',
        );
      },
    },
  };
}
