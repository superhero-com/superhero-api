import { MigrationInterface, QueryRunner } from 'typeorm';

export class TimelineLikes1797926401000 implements MigrationInterface {
  async up(q: QueryRunner) {
    // The key leads with tx_hash because every deleted transaction cascades here.
    await q.query(`CREATE TABLE timeline_like_events (
      tx_hash varchar NOT NULL REFERENCES txs(hash) ON DELETE CASCADE,
      contract text NOT NULL, event_index integer NOT NULL,
      post_id text NOT NULL, wallet text NOT NULL,
      delta smallint NOT NULL CHECK (delta IN (-1, 1)),
      PRIMARY KEY (tx_hash, contract, event_index)
    )`);
    await q.query(
      'CREATE INDEX timeline_like_events_post ON timeline_like_events (contract, post_id, wallet) INCLUDE (delta)',
    );
    await q.query(`CREATE TABLE timeline_like_coverage (
      contract text PRIMARY KEY, height integer NOT NULL,
      target integer, cursor text
    )`);
  }

  async down(q: QueryRunner) {
    await q.query('DROP TABLE timeline_like_coverage, timeline_like_events');
  }
}
