import { MigrationInterface, QueryRunner } from 'typeorm';

export class ShortsTips1796076000000 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(
      'ALTER TABLE tips ADD COLUMN indexed_tx_hash varchar REFERENCES txs(hash) ON DELETE CASCADE',
    );
    await db.query(
      'CREATE INDEX tips_indexed_tx ON tips(indexed_tx_hash) WHERE indexed_tx_hash IS NOT NULL',
    );
    await db.query(
      'CREATE INDEX tips_short_target ON tips(type,receiver_address) WHERE indexed_tx_hash IS NOT NULL',
    );
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query('DROP INDEX tips_short_target');
    await db.query('DROP INDEX tips_indexed_tx');
    await db.query('ALTER TABLE tips DROP COLUMN indexed_tx_hash');
  }
}
