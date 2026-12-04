import { QueryRunner } from 'typeorm';
import { FeatureMigration } from './support/feature-migration';

/** HTTP callers never receive a database login or execute arbitrary SQL. */
export class ShortsHttpPublisher1796371200000 extends FeatureMigration {
  readonly steps = {
    ShortsHttpPublisher: {
      async up(db: QueryRunner) {
        const [{ schema }] = await db.query(
          'SELECT current_schema() AS schema',
        );
        const s = `"${String(schema).replaceAll('"', '""')}"`;
        const [{ definition }] = await db.query(
          "SELECT pg_get_functiondef('shorts_publication(text,jsonb)'::regprocedure) AS definition",
        );
        const start =
          'SELECT * INTO login FROM pg_catalog.pg_roles WHERE rolname=session_user;';
        const end = `SELECT * INTO binding FROM ${s}.shorts_publishing_contracts`;
        if (
          definition.split(start).length !== 2 ||
          definition.split(end).length !== 2 ||
          !definition.includes("'mainnetPublishingVersion',1") ||
          definition.split(
            'IF FOUND AND (job.contract<>binding.contract OR job.lease_until>clock_timestamp())',
          ).length !== 2 ||
          definition.split(
            "AND status='queued' ORDER BY created_at,id LIMIT 1 FOR UPDATE;",
          ).length !== 2
        )
          throw new Error('Unexpected HTTP publication predecessor');
        const authority = `SELECT * INTO login FROM pg_catalog.pg_roles WHERE rolname=session_user;
          IF current_user<>session_user OR NOT ${s}.shorts_api_publication_authorized(session_user)
            OR action NOT IN ('verify','claim','persist','authorize','renew','release','settle','reconcile','expire') THEN
            RAISE EXCEPTION 'HTTP publication authority required' USING ERRCODE='SH401';
          END IF;
          principal.kind='publisher'; principal.role_oid=login.oid; principal.role_name=session_user;
          principal.network=payload->>'network'; principal.contract=payload->>'contract';
          `;
        const previous = definition.slice(
          definition.indexOf(start),
          definition.indexOf(end),
        );
        const updated = definition
          .replace(previous, authority)
          .replaceAll('shorts_publication(', 'shorts_http_publication(')
          .replace('SECURITY DEFINER', 'SECURITY INVOKER')
          .replace(
            'IF FOUND AND (job.contract<>binding.contract OR job.lease_until>clock_timestamp())',
            "IF FOUND AND (job.contract<>binding.contract OR job.lease_until>clock_timestamp() OR (payload ? 'id' AND job.id IS DISTINCT FROM payload->>'id'))",
          )
          .replace(
            "AND status='queued' ORDER BY created_at,id LIMIT 1 FOR UPDATE;",
            "AND status='queued' AND (NOT payload ? 'id' OR id=payload->>'id') ORDER BY created_at,id LIMIT 1 FOR UPDATE;",
          )
          .replace(
            "'mainnetPublishingVersion',1",
            "'mainnetPublishingVersion',1,'httpPublisherVersion',1",
          );
        await db.query(updated);
        await db.query(
          `GRANT EXECUTE ON FUNCTION ${s}.shorts_http_publication(text,jsonb) TO PUBLIC`,
        );
      },
      async down() {
        throw new Error(
          'Preserve publication journals; replace the HTTP boundary forward',
        );
      },
    },
  };
}
