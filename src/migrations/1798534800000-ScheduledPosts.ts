import { MigrationInterface, QueryRunner } from 'typeorm';

// Relayed posts were stored under the account that paid for the call. The
// author is the third argument of a call the contract accepted.
const RELAYED = `
  FROM txs t
  WHERE t.hash = p.tx_hash
    AND p.type = 'post_without_tip_sig'
    AND t.function = 'post_without_tip_sig'
    AND t.raw->>'returnType' = 'ok'
    AND t.raw->'arguments'->2->>'value' LIKE 'ak\\_%'`;

export class ScheduledPosts1798534800000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TABLE scheduled_posts (
      id uuid PRIMARY KEY,
      scope text NOT NULL,
      author varchar(100) NOT NULL,
      token_hash char(64) NOT NULL,
      title text NOT NULL,
      media jsonb NOT NULL,
      digest char(64) NOT NULL,
      publish_at timestamptz NOT NULL,
      state varchar(20) NOT NULL CHECK (state IN (
        'quoted', 'awaiting_payment', 'scheduled', 'publishing',
        'published', 'cancelled', 'missed', 'failed', 'payment_failed')),
      failure varchar(40),
      amount numeric(40) NOT NULL,
      quote_gas_price numeric(40) NOT NULL,
      quote_expires_at timestamptz NOT NULL,
      signature bytea,
      signature_key_id varchar(32),
      payment_hash varchar(100),
      payment_tx text,
      payment_ttl integer,
      publish_hash varchar(100),
      publish_tx bytea,
      publish_tx_key_id varchar(32),
      publish_ttl integer,
      publish_height integer,
      actual_cost numeric(40),
      published_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK (state NOT IN ('awaiting_payment', 'scheduled', 'publishing') OR signature IS NOT NULL),
      CHECK (state NOT IN ('published', 'cancelled', 'missed', 'failed', 'payment_failed')
        OR (signature IS NULL AND publish_tx IS NULL)),
      CHECK (state <> 'publishing' OR (publish_hash IS NOT NULL AND publish_tx IS NOT NULL))
    )`);
    await db.query(
      `CREATE INDEX scheduled_posts_due ON scheduled_posts (state, publish_at)`,
    );
    await db.query(
      `CREATE INDEX scheduled_posts_author ON scheduled_posts (author, publish_at)`,
    );
    await db.query(
      `CREATE UNIQUE INDEX scheduled_posts_payment ON scheduled_posts (payment_hash)`,
    );
    await db.query(
      `CREATE UNIQUE INDEX scheduled_posts_publish ON scheduled_posts (publish_hash)`,
    );

    // Every payment that names a scheduled post, also the late, extra and wrong
    // ones, with what became of it. No foreign key: an unpaid quote is deleted,
    // and money that arrives for it later still has to be recorded.
    await db.query(`CREATE TABLE scheduled_post_payments (
      hash varchar(100) PRIMARY KEY,
      scope text NOT NULL,
      schedule_id uuid,
      sender varchar(100) NOT NULL,
      amount numeric(40) NOT NULL,
      height integer NOT NULL,
      problem varchar(40),
      outcome varchar(12) NOT NULL CHECK (outcome IN ('held', 'used', 'undecided')),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK (problem IS NULL OR outcome = 'undecided')
    )`);
    await db.query(
      `CREATE UNIQUE INDEX scheduled_post_payments_one ON scheduled_post_payments (schedule_id)
       WHERE problem IS NULL`,
    );

    // Outlives the text and the signature, so a leaked copy stays recognisable.
    await db.query(`CREATE TABLE scheduled_post_digests (
      author varchar(100) NOT NULL,
      digest char(64) NOT NULL,
      first_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (author, digest)
    )`);

    await db.query(
      `UPDATE posts p SET sender_address = t.raw->'arguments'->2->>'value' ${RELAYED}`,
    );
  }

  async down(db: QueryRunner) {
    await db.query(
      `UPDATE posts p SET sender_address = t.caller_id ${RELAYED}`,
    );
    await db.query('DROP TABLE scheduled_post_digests');
    await db.query('DROP TABLE scheduled_post_payments');
    await db.query('DROP TABLE scheduled_posts');
  }
}
