import { QueryRunner } from 'typeorm';
import { FeatureMigration } from './support/feature-migration';

/** HTTP workers authenticate at the API; SQL uses the API's existing login. */
export class ShortsApiCoordinator1796241600000 extends FeatureMigration {
  readonly steps = {
    ShortsApiCoordinator: {
      async up(db: QueryRunner) {
        const [{ schema }] = await db.query(
          'SELECT current_schema() AS schema',
        );
        const s = `"${String(schema).replaceAll('"', '""')}"`;
        // This predicate grants no authority: the caller must already have the
        // API's ordinary table permissions. Legacy worker logins cannot use it.
        await db.query(`CREATE FUNCTION ${s}.shorts_api_coordinator_authorized(login name)
          RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
          SET search_path=pg_catalog,pg_temp AS $authority$
          SELECT pg_catalog.has_table_privilege(login,'${s}.shorts_runtime','SELECT')
            AND NOT EXISTS (
              SELECT FROM (VALUES ('shorts_ingestion'),('shorts_content'),
                ('shorts_media_workers'),('shorts_worker_operations')) AS tables(name)
              CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE')) AS permissions(name)
              WHERE NOT pg_catalog.has_table_privilege(login,
                format('%I.%I',${"'" + String(schema).replaceAll("'", "''") + "'"},tables.name),permissions.name))
          $authority$`);
        const [{ definition }] = await db.query(
          "SELECT pg_get_functiondef('shorts_media_worker(text,jsonb)'::regprocedure) AS definition",
        );
        const start =
          'SELECT * INTO login FROM pg_catalog.pg_roles WHERE rolname=session_user;';
        const end = `SELECT * INTO runtime FROM ${s}.shorts_runtime`;
        if (
          definition.split(start).length !== 2 ||
          definition.split(end).length !== 2 ||
          !definition.includes('"httpOperationsVersion":1')
        )
          throw new Error('Unexpected API coordinator migration predecessor');
        const from = definition.slice(
          definition.indexOf(start),
          definition.indexOf(end),
        );
        const authority = `SELECT * INTO login FROM pg_catalog.pg_roles WHERE rolname=session_user;
          IF current_user<>session_user OR NOT ${s}.shorts_api_coordinator_authorized(session_user) THEN
            RAISE EXCEPTION 'API database authority required' USING ERRCODE='SH401';
          END IF;
          SELECT payload->>'network' AS network,payload->>'contract' AS contract INTO binding;
          `;
        const updated = definition
          .replace(from, authority)
          .replace(
            `binding ${s}.shorts_worker_principals%ROWTYPE;`,
            'binding record;',
          )
          .replaceAll('shorts_media_worker(', 'shorts_api_coordinator(')
          .replace('SECURITY DEFINER', 'SECURITY INVOKER')
          .replace(
            "IF payload->>'network' IS DISTINCT FROM binding.network",
            "IF NOT FOUND OR payload->>'network' IS DISTINCT FROM binding.network",
          )
          .replace(
            '"httpOperationsVersion":1',
            '"apiCoordinatorVersion":1,"httpOperationsVersion":1',
          );
        await db.query(updated);
        // Invoker execution cannot elevate a restricted database role. All SQL
        // runs with the existing API login; shared HTTP secrets never enter SQL.
        // The original-media validator is also invoker-only and validates JSON;
        // it grants no table access or ability to publish content.
        await db.query(
          `GRANT EXECUTE ON FUNCTION ${s}.shorts_api_coordinator(text,jsonb) TO PUBLIC;
           GRANT EXECUTE ON FUNCTION ${s}.shorts_validate_original(jsonb) TO PUBLIC`,
        );
        const [{ generation }] = await db.query(
          "SELECT to_regprocedure('shorts_delivery_generation_guard()') AS generation",
        );
        if (generation) {
          const [{ definition: guard }] = await db.query(
            'SELECT pg_get_functiondef($1::regprocedure) AS definition',
            [generation],
          );
          const enrolled = `NOT EXISTS(SELECT FROM ${s}.shorts_worker_principals WHERE role_oid=job.lease_principal AND role_name=session_user
            AND network=NEW.network AND contract=NEW.contract AND enabled)`;
          if (guard.split(enrolled).length !== 2)
            throw new Error(
              'Unexpected delivery generation authority predecessor',
            );
          await db.query(
            guard.replace(
              enrolled,
              `(${enrolled} AND NOT ${s}.shorts_api_coordinator_authorized(session_user))`,
            ),
          );
        }
      },
      async down() {
        throw new Error(
          'Preserve API coordinator leases and operation receipts; replace forward',
        );
      },
    },
  };
}
