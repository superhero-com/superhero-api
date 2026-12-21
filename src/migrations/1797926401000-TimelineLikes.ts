import { MigrationInterface, QueryRunner } from 'typeorm';

export class TimelineLikes1797926401000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`CREATE TABLE timeline_like_events (
      network text NOT NULL, contract text NOT NULL,
      tx_hash text NOT NULL, event_index integer NOT NULL,
      post_id text NOT NULL, wallet text NOT NULL CHECK (wallet <> ''),
      delta smallint NOT NULL CHECK (delta IN (-1, 1)),
      PRIMARY KEY (network, contract, tx_hash, event_index)
    )`);
    // The empty wallet holds a post's total. Real wallet keys are ak_ addresses.
    // A backward sync can temporarily encounter an unlike before the like.
    await q.query(`CREATE TABLE timeline_like_balances (
      network text NOT NULL, contract text NOT NULL,
      post_id text NOT NULL, wallet text NOT NULL, balance bigint NOT NULL,
      PRIMARY KEY (network, contract, post_id, wallet)
    )`);
    await q.query(`CREATE TABLE timeline_like_coverage (
      network text NOT NULL, contract text NOT NULL, height integer NOT NULL,
      target integer, cursor text, ready boolean NOT NULL DEFAULT false,
      PRIMARY KEY (network, contract)
    )`);
  }

  async down(q: QueryRunner) {
    await q.query(
      'DROP TABLE timeline_like_coverage, timeline_like_balances, timeline_like_events',
    );
  }
}
