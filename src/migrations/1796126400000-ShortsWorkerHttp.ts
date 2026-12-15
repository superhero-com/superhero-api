import { QueryRunner } from 'typeorm';
import { FeatureMigration } from './support/feature-migration';

export class ShortsWorkerHttp1796126400000 extends FeatureMigration {
  readonly steps = {
    ShortsWorkerHttp: {
      async up(db: QueryRunner) {
        const [{ schema }] = await db.query(
          'SELECT current_schema() AS schema',
        );
        const s = `"${String(schema).replaceAll('"', '""')}"`;
        await db.query(`CREATE TABLE ${s}.shorts_worker_operations (
          principal oid NOT NULL, operation_id uuid NOT NULL,
          request jsonb NOT NULL CHECK(octet_length(request::text)<=262144),
          result jsonb, completed boolean NOT NULL DEFAULT false,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          PRIMARY KEY(principal,operation_id));
          REVOKE ALL ON ${s}.shorts_worker_operations FROM PUBLIC`);
        const [{ definition }] = await db.query(
          "SELECT pg_get_functiondef('shorts_media_worker(text,jsonb)'::regprocedure) AS definition",
        );
        const marker = "IF action='verify' THEN RETURN '";
        if (
          definition.split(marker).length !== 2 ||
          definition.split('DECLARE').length !== 2
        )
          throw new Error('Unexpected worker HTTP migration predecessor');
        const envelope = `
      IF action IN ('operation','operation-status') THEN
        IF payload->>'operationId' IS NULL OR payload->>'operationId' !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
          OR jsonb_typeof(payload->'data') IS DISTINCT FROM 'object' THEN
          RAISE EXCEPTION 'Invalid worker operation' USING ERRCODE='SH400';
        END IF;
        IF action='operation-status' THEN
          SELECT * INTO operation FROM ${s}.shorts_worker_operations
            WHERE principal=login.oid AND operation_id=(payload->>'operationId')::uuid;
          IF NOT FOUND THEN RETURN jsonb_build_object('completed',false); END IF;
          IF operation.request->'data'->>'network' IS DISTINCT FROM binding.network
            OR operation.request->'data'->>'contract' IS DISTINCT FROM binding.contract THEN
            RAISE EXCEPTION 'Operation scope changed' USING ERRCODE='SH409';
          END IF;
          RETURN jsonb_build_object('completed',operation.completed,'action',operation.request->>'action',
            'result',operation.result,'createdAt',operation.created_at);
        END IF;
        IF payload->>'action' IS NULL OR payload->>'action' NOT IN
          ('verify','pulse','stop','claim','heartbeat','fail','defer','complete') THEN
          RAISE EXCEPTION 'Invalid worker action' USING ERRCODE='SH400';
        END IF;
        operation_request := jsonb_build_object('action',payload->>'action','data',payload->'data');
        INSERT INTO ${s}.shorts_worker_operations(principal,operation_id,request)
          VALUES(login.oid,(payload->>'operationId')::uuid,operation_request)
          ON CONFLICT DO NOTHING;
        SELECT * INTO operation FROM ${s}.shorts_worker_operations
          WHERE principal=login.oid AND operation_id=(payload->>'operationId')::uuid FOR UPDATE;
        IF operation.request IS DISTINCT FROM operation_request THEN
          RAISE EXCEPTION 'Operation identity reused' USING ERRCODE='SH409';
        END IF;
        IF operation.completed THEN
          IF payload->>'action'='claim' AND operation.result IS NOT NULL AND operation.result<>'null'::jsonb
            AND NOT EXISTS(SELECT FROM ${s}.shorts_ingestion j WHERE j.network=binding.network
              AND j.contract=binding.contract AND j.id=operation.result->>'id'
              AND j.fence=(operation.result->>'fence')::bigint
              AND j.lease_token=(operation.result->>'lease_token')::uuid
              AND j.lease_principal=login.oid AND j.lease_until>clock_timestamp() AND j.status='processing') THEN
            RAISE EXCEPTION 'Claim expired or replaced' USING ERRCODE='SH409';
          END IF;
          IF payload->>'action'='heartbeat' AND NOT EXISTS(SELECT FROM ${s}.shorts_ingestion j
            WHERE j.network=binding.network AND j.contract=binding.contract
              AND j.id=payload->'data'->>'id' AND j.fence=(payload->'data'->>'fence')::bigint
              AND j.lease_token=(payload->'data'->>'leaseToken')::uuid
              AND j.lease_principal=login.oid AND j.lease_until>clock_timestamp() AND j.status='processing') THEN
            RETURN 'false'::jsonb;
          END IF;
          RETURN operation.result;
        END IF;
        output := ${s}.shorts_media_worker(payload->>'action',payload->'data');
        UPDATE ${s}.shorts_worker_operations SET completed=true,result=output
          WHERE principal=login.oid AND operation_id=(payload->>'operationId')::uuid;
        RETURN output;
      END IF;
      `;
        const updated = definition
          .replace(
            'DECLARE',
            `DECLARE operation ${s}.shorts_worker_operations%ROWTYPE; operation_request jsonb;`,
          )
          .replace(marker, () => envelope + marker)
          .replace(
            /(IF action='verify' THEN RETURN ')\{/,
            '$1{"httpOperationsVersion":1,',
          );
        await db.query(updated);
      },
      async down() {
        throw new Error(
          'Preserve durable worker operation identities; replace forward',
        );
      },
    },
  };
}
