import { ViewColumn, ViewEntity, PrimaryColumn } from 'typeorm';

/**
 * One row per poll: a poll can be registered again, one was 30 times. The calls
 * of a micro block share their time, so the nonce orders them. A close height
 * can be any integer, and LEAST would give a poll without one the limit.
 */
@ViewEntity({
  name: 'governance_poll_view',
  materialized: false,
  synchronize: true,
  expression: `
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
  `,
  // NOTE: no contract_id filter, the registry differs per network. Only its
  // calls get governance data.
})
export class GovernancePoll {
  @PrimaryColumn()
  @ViewColumn()
  hash: string;

  @ViewColumn()
  block_hash: string;

  @ViewColumn()
  block_height: number;

  @ViewColumn()
  caller_id?: string;

  @ViewColumn()
  function: string;

  @ViewColumn()
  created_at: Date;

  @ViewColumn()
  _version: number;

  @ViewColumn()
  author?: string;

  @ViewColumn()
  metadata?: {
    link: string;
    title: string;
    spec_ref: number[];
    description: string;
  };

  @ViewColumn()
  poll_seq_id?: string;

  @ViewColumn()
  close_height?: number;

  @ViewColumn()
  poll_address?: string;

  @ViewColumn()
  vote_options?: Array<{
    key: number;
    val: string;
  }>;

  @ViewColumn()
  create_height?: number;

  @ViewColumn()
  close_at_height?: number;

  @ViewColumn()
  votes_count: number;

  @ViewColumn()
  votes_revoked_count: number;

  @ViewColumn()
  votes_count_by_option?: Record<string, number>;
}
