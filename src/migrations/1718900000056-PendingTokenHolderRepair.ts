import { MigrationInterface, QueryRunner } from 'typeorm';

export class PendingTokenHolderRepair1718900000056 implements MigrationInterface {
  name = 'PendingTokenHolderRepair1718900000056';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE token ADD COLUMN holder_repair_id uuid',
    );
    await queryRunner.query(
      'CREATE INDEX idx_token_pending_holder_repair ON token (sale_address) WHERE holder_repair_id IS NOT NULL',
    );
    await queryRunner.query(
      'CREATE INDEX idx_token_room_holder_scan ON token (sale_address) WHERE has_nostr_room AND holder_repair_id IS NULL',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX idx_token_room_holder_scan');
    await queryRunner.query('DROP INDEX idx_token_pending_holder_repair');
    await queryRunner.query('ALTER TABLE token DROP COLUMN holder_repair_id');
  }
}
