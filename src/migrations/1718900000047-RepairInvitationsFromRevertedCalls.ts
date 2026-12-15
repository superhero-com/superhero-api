import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The affiliation indexer used to apply reverted redeem/revoke calls. Rebuild
 * each invitation that points at one from its code's last successful call.
 */
export class RepairInvitationsFromRevertedCalls1718900000047 implements MigrationInterface {
  name = 'RepairInvitationsFromRevertedCalls1718900000047';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const repairs: Array<{
      id: number;
      function: string | null;
      hash: string | null;
      micro_time: string | null;
      invitee: string | null;
    }> = await queryRunner.query(`
      SELECT i."id", last."function", last."hash", last."micro_time",
             last."raw"->'arguments'->0->>'value' AS "invitee"
      FROM "invitations" i
      JOIN "txs" reg ON reg."hash" = i."tx_hash"
      LEFT JOIN LATERAL (
        SELECT t."function", t."hash", t."micro_time", t."raw"
        FROM "txs" t
        WHERE t."contract_id" = reg."contract_id"
          AND t."raw"->>'returnType' = 'ok'
          AND (
            (t."function" = 'redeem_invitation_code'
              AND t."caller_id" = i."receiver_address")
            OR (t."function" = 'revoke_invitation_code'
              AND t."raw"->'arguments'->0->>'value' = i."receiver_address")
          )
        ORDER BY t."block_height" DESC, t."micro_time" DESC
        LIMIT 1
      ) last ON true
      WHERE EXISTS (
        SELECT 1 FROM "txs" bad
        WHERE bad."hash" IN (i."claim_tx_hash", i."revoke_tx_hash")
          AND bad."raw"->>'returnType' IS DISTINCT FROM 'ok'
      )
    `);

    for (const repair of repairs) {
      const claimed = repair.function === 'redeem_invitation_code';
      const revoked = repair.function === 'revoke_invitation_code';
      // A Date parameter, like the indexer's own writes, so the timestamp
      // column gets the same wall-clock convention.
      await queryRunner.query(
        `UPDATE "invitations"
         SET "status" = $2, "invitee_address" = $3, "claim_tx_hash" = $4,
             "revoke_tx_hash" = $5, "status_updated_at" = $6
         WHERE "id" = $1`,
        [
          repair.id,
          claimed ? 'claimed' : revoked ? 'revoked' : 'pending',
          claimed ? repair.invitee : null,
          claimed ? repair.hash : null,
          revoked ? repair.hash : null,
          repair.micro_time ? new Date(Number(repair.micro_time)) : null,
        ],
      );
    }
  }

  public async down(): Promise<void> {
    // The rows it rewrote were wrong; there is nothing to restore.
  }
}
