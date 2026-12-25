import { MigrationInterface, QueryRunner } from 'typeorm';

const ONE_ROW_PER_POLL = `
    SELECT
      add_poll.hash,
      add_poll.block_hash,
      add_poll.block_height,
      add_poll.caller_id,
      add_poll.function,
      add_poll.created_at,
      add_poll._version,
      poll->>'author' AS author,
      poll->'metadata' AS metadata,
      poll->>'poll_seq_id' AS poll_seq_id,
      CASE WHEN poll->>'close_height' IS NOT NULL THEN
        LEAST(GREATEST((poll->>'close_height')::numeric, 0), 2147483647)::int
      END AS close_height,
      poll->>'poll_address' AS poll_address,
      poll->'vote_options' AS vote_options,
      (poll->>'create_height')::int AS create_height,
      (poll->>'close_at_height')::int AS close_at_height,
      COALESCE(tally.votes_count, 0) AS votes_count,
      COALESCE(tally.votes_count_by_option, '{}'::jsonb) AS votes_count_by_option,
      COALESCE(revocations.votes_revoked_count, 0) AS votes_revoked_count
    FROM (
      SELECT DISTINCT ON (data->'governance'->'data'->>'poll_address')
        hash,
        block_hash,
        block_height,
        caller_id,
        function,
        created_at,
        (data->'governance'->>'_version')::int AS _version,
        data->'governance'->'data' AS poll
      FROM txs
      WHERE function = 'add_poll'
        AND data->'governance'->'data'->>'poll_address' IS NOT NULL
      ORDER BY
        data->'governance'->'data'->>'poll_address',
        (data->'governance'->'data'->>'poll_seq_id')::numeric
    ) add_poll
    LEFT JOIN (
      SELECT
        poll_address,
        SUM(votes)::int AS votes_count,
        jsonb_object_agg(option, votes) AS votes_count_by_option
      FROM (
        SELECT poll_address, option, COUNT(*)::int AS votes
        FROM (
          SELECT DISTINCT ON (
            data->'governance'->'data'->>'poll_address',
            data->'governance'->'data'->>'voter'
          )
            function,
            data->'governance'->'data'->>'poll_address' AS poll_address,
            data->'governance'->'data'->>'option' AS option
          FROM txs
          WHERE function IN ('vote', 'revoke_vote')
            AND data->'governance'->'data'->>'voter' IS NOT NULL
          ORDER BY
            data->'governance'->'data'->>'poll_address',
            data->'governance'->'data'->>'voter',
            block_height DESC,
            micro_time DESC,
            (raw->>'nonce')::bigint DESC
        ) last_calls
        WHERE function = 'vote' AND option IS NOT NULL
        GROUP BY poll_address, option
      ) options
      GROUP BY poll_address
    ) tally ON tally.poll_address = poll->>'poll_address'
    LEFT JOIN (
      SELECT
        data->'governance'->'data'->>'poll_address' AS poll_address,
        COUNT(*)::int AS votes_revoked_count
      FROM txs
      WHERE function = 'revoke_vote'
      GROUP BY data->'governance'->'data'->>'poll_address'
    ) revocations ON revocations.poll_address = poll->>'poll_address'
  `;

const ONE_ROW_PER_REGISTRATION = `
    SELECT 
      hash,
      block_hash,
      block_height,
      caller_id,
      function,
      created_at,
      (data->'governance'->>'_version')::int as _version,
      data->'governance'->'data'->>'author' as author,
      data->'governance'->'data'->'metadata' as metadata,
      data->'governance'->'data'->>'poll_seq_id' as poll_seq_id,
      (data->'governance'->'data'->>'close_height')::int as close_height,
      data->'governance'->'data'->>'poll_address' as poll_address,
      data->'governance'->'data'->'vote_options' as vote_options,
      (data->'governance'->'data'->>'create_height')::int as create_height,
      (data->'governance'->'data'->>'close_at_height')::int as close_at_height,
      (
        SELECT COUNT(*)::int
        FROM txs v
        WHERE v.function = 'vote'
          AND v.data->'governance'->'data'->>'poll_address' = txs.data->'governance'->'data'->>'poll_address'
          AND v.data->'governance'->'data'->>'voter' IS NOT NULL
          AND v.data->'governance' IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM txs r
            WHERE r.function = 'revoke_vote'
              AND r.data->'governance'->'data'->>'poll_address' = txs.data->'governance'->'data'->>'poll_address'
              AND r.data->'governance'->'data'->>'voter' = v.data->'governance'->'data'->>'voter'
              AND r.data->'governance' IS NOT NULL
              AND (
                r.block_height > v.block_height
                OR (r.block_height = v.block_height AND r.micro_time > v.micro_time)
              )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM txs v2
            WHERE v2.function = 'vote'
              AND v2.data->'governance'->'data'->>'poll_address' = txs.data->'governance'->'data'->>'poll_address'
              AND v2.data->'governance'->'data'->>'voter' = v.data->'governance'->'data'->>'voter'
              AND v2.data->'governance' IS NOT NULL
              AND (
                v2.block_height > v.block_height
                OR (v2.block_height = v.block_height AND v2.micro_time > v.micro_time)
              )
          )
      )::int as votes_count,
      (
        SELECT COALESCE(jsonb_object_agg(option_key::text, vote_count), '{}'::jsonb)
        FROM (
          SELECT 
            (latest_votes.data->'governance'->'data'->>'option')::int as option_key,
            COUNT(*)::int as vote_count
          FROM (
            SELECT DISTINCT ON (v.data->'governance'->'data'->>'voter')
              v.*
            FROM txs v
            WHERE v.function = 'vote'
              AND v.data->'governance'->'data'->>'poll_address' = txs.data->'governance'->'data'->>'poll_address'
              AND v.data->'governance'->'data'->>'voter' IS NOT NULL
              AND v.data->'governance'->'data'->>'option' IS NOT NULL
              AND v.data->'governance' IS NOT NULL
            ORDER BY 
              v.data->'governance'->'data'->>'voter',
              v.block_height DESC,
              v.micro_time DESC
          ) latest_votes
          WHERE NOT EXISTS (
            SELECT 1
            FROM txs r
            WHERE r.function = 'revoke_vote'
              AND r.data->'governance'->'data'->>'poll_address' = txs.data->'governance'->'data'->>'poll_address'
              AND r.data->'governance'->'data'->>'voter' = latest_votes.data->'governance'->'data'->>'voter'
              AND r.data->'governance' IS NOT NULL
              AND (
                r.block_height > latest_votes.block_height
                OR (r.block_height = latest_votes.block_height AND r.micro_time > latest_votes.micro_time)
              )
          )
          GROUP BY (latest_votes.data->'governance'->'data'->>'option')::int
        ) option_counts
      ) as votes_count_by_option,
      (
        SELECT COUNT(*)
        FROM txs r
        WHERE r.function = 'revoke_vote'
          AND r.data->'governance'->'data'->>'poll_address' = txs.data->'governance'->'data'->>'poll_address'
          AND r.data->'governance' IS NOT NULL
      )::int as votes_revoked_count
    FROM txs
    WHERE function = 'add_poll'
      AND data->'governance' IS NOT NULL
      AND data->'governance'->'data'->>'poll_address' IS NOT NULL
  `;

async function replaceView(queryRunner: QueryRunner, expression: string) {
  await queryRunner.query(
    `CREATE OR REPLACE VIEW "governance_poll_view" AS ${expression}`,
  );
  // TypeORM compares the entity with this copy when it synchronizes.
  if (await queryRunner.hasTable('typeorm_metadata')) {
    await queryRunner.query(
      `UPDATE "typeorm_metadata" SET "value" = $1 WHERE "type" = 'VIEW' AND "name" = 'governance_poll_view'`,
      [expression.trim()],
    );
  }
}

/** Also counts all votes in one pass instead of once per poll. */
export class GovernancePollViewPerPoll1798286400000 implements MigrationInterface {
  name = 'GovernancePollViewPerPoll1798286400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await replaceView(queryRunner, ONE_ROW_PER_POLL);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await replaceView(queryRunner, ONE_ROW_PER_REGISTRATION);
  }
}
