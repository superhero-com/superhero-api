import { QueryRunner } from 'typeorm';
import { FeatureMigration } from './support/feature-migration';

/** The admin can inspect a safe projection and change visibility, never review evidence. */
export class ShortsAdminVisibility1796860800000 extends FeatureMigration {
  readonly steps = {
    ShortsAdminVisibility: {
      async up(db: QueryRunner) {
        const [{ schema }] = await db.query(
          'SELECT current_schema() AS schema',
        );
        const s = `"${String(schema).replaceAll('"', '""')}"`;
        await db.query(`CREATE VIEW ${s}.shorts_admin_content AS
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
                OR (body->'safety'->>'status'='review'
                  AND length(body->'safety'->>'evidenceHash')>0
                  AND body->>'visualReviewHash'=body->'safety'->>'evidenceHash'),false) AS can_restore
          FROM ${s}.shorts_content;
          REVOKE ALL ON ${s}.shorts_admin_content FROM PUBLIC`);
        // Lock the same content row as the API's metadata service. The complete
        // JSON is never accepted from the caller and existing review fields survive.
        await db.query(`CREATE FUNCTION ${s}.shorts_admin_set_hidden(
          net text,ctr text,sid text,hidden boolean,reason text,operator text,expected_revision bigint)
          RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
          SET search_path=pg_catalog,pg_temp SET lock_timeout='5s' SET statement_timeout='15s'
          AS $visibility$
          DECLARE item ${s}.shorts_content%ROWTYPE; changed_at bigint;
          BEGIN
            IF net IS NULL OR net NOT IN ('ae_uat','ae_mainnet') OR ctr IS NULL OR ctr !~ '^ct_[a-zA-Z0-9]{1,97}$'
              OR sid IS NULL OR sid !~ '^[a-zA-Z0-9_-]{1,80}$' OR hidden IS NULL
              OR reason IS NULL OR length(btrim(reason))<3 OR length(reason)>1000
              OR operator IS NULL OR length(btrim(operator))<1 OR length(operator)>320
              OR expected_revision IS NULL OR expected_revision<1 THEN
              RAISE EXCEPTION 'Invalid visibility request' USING ERRCODE='SH400';
            END IF;
            SELECT * INTO item FROM ${s}.shorts_content WHERE network=net AND contract=ctr AND id=sid FOR UPDATE;
            IF NOT FOUND THEN RAISE EXCEPTION 'Short not found' USING ERRCODE='SH404'; END IF;
            IF coalesce(item.body->'adminHidden'='true'::jsonb,false)=hidden THEN
              RETURN jsonb_build_object('hidden',hidden,'changed',false,'revision',item.revision::text);
            END IF;
            IF item.revision<>expected_revision THEN
              RAISE EXCEPTION 'Short changed; refresh before changing visibility' USING ERRCODE='SH409';
            END IF;
            IF NOT hidden AND NOT coalesce(item.body->>'publication' IS DISTINCT FROM 'withdrawn'
              AND item.body->>'moderation'='approved'
              AND (item.body->'safety'->>'status'='no_flags'
                OR (item.body->'safety'->>'status'='review'
                  AND length(item.body->'safety'->>'evidenceHash')>0
                  AND item.body->>'visualReviewHash'=item.body->'safety'->>'evidenceHash')),false) THEN
              RAISE EXCEPTION 'Restore requires current review approval and valid safety evidence; withdrawn content cannot be restored'
                USING ERRCODE='SH409';
            END IF;
            changed_at=floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
            UPDATE ${s}.shorts_content SET body=jsonb_set(body,'{adminHidden}',to_jsonb(hidden))
              || jsonb_build_object('visibilityHistory',coalesce(body->'visibilityHistory','[]'::jsonb)
                || jsonb_build_array(jsonb_build_object('at',changed_at,'operator',btrim(operator),
                  'databaseRole',session_user,'reason',btrim(reason),'hidden',hidden))),revision=revision+1
              WHERE network=net AND contract=ctr AND id=sid;
            RETURN jsonb_build_object('hidden',hidden,'changed',true,'revision',(item.revision+1)::text);
          END $visibility$;
          REVOKE ALL ON FUNCTION ${s}.shorts_admin_set_hidden(text,text,text,boolean,text,text,bigint) FROM PUBLIC`);
        // Existing SQL outboxes and the shorts_updated notification handle the
        // change across API processes. Invalidate any old worker leases as well.
        for (const name of [
          'shorts_schedule_stream',
          'shorts_schedule_lifecycle',
        ]) {
          const [{ definition }] = await db.query(
            'SELECT pg_get_functiondef($1::regprocedure) AS definition',
            [`${s}.${name}()`],
          );
          if (
            definition.split("OLD.body->'moderation'").length !== 2 ||
            definition.split("NEW.body->'moderation'").length !== 2
          )
            throw new Error('Unexpected Shorts policy trigger predecessor');
          await db.query(
            definition
              .replace(
                "OLD.body->'moderation'",
                "OLD.body->'adminHidden',OLD.body->'moderation'",
              )
              .replace(
                "NEW.body->'moderation'",
                "NEW.body->'adminHidden',NEW.body->'moderation'",
              ),
          );
        }
        const [role] = await db.query(
          "SELECT 1 FROM pg_roles WHERE rolname='superhero_admin'",
        );
        if (role)
          await db.query(`GRANT SELECT ON ${s}.shorts_admin_content TO superhero_admin;
          GRANT EXECUTE ON FUNCTION ${s}.shorts_admin_set_hidden(text,text,text,boolean,text,text,bigint) TO superhero_admin`);
      },
      async down() {
        throw new Error(
          'Preserve admin visibility restrictions and audit history; replace forward',
        );
      },
    },
  };
}
