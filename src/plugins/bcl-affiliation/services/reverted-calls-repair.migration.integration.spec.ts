import 'dotenv/config';
import { Invitation } from '@/affiliation/entities/invitation.entity';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { RepairInvitationsFromRevertedCalls1718900000047 } from '@/migrations/1718900000047-RepairInvitationsFromRevertedCalls';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';

const d = process.env.DB_HOST ? describe : describe.skip;

d('RepairInvitationsFromRevertedCalls migration (integration)', () => {
  let db: IsolatedDb;

  const CONTRACT = 'ct_affiliation';
  const INVITER = 'ak_inviter';
  const STRANGER = 'ak_stranger';
  const INVITEE = 'ak_invitee';
  let height = 1000;

  const tx = (
    fn: string,
    args: unknown[],
    {
      hash,
      caller = INVITER,
      returnType = 'ok',
      contract = CONTRACT,
    }: {
      hash: string;
      caller?: string;
      returnType?: string;
      contract?: string;
    },
  ) => {
    height += 1;
    return db.dataSource.getRepository(Tx).save({
      hash,
      block_hash: `mh_${height}`,
      block_height: height,
      micro_index: '0',
      micro_time: String(1700000000000 + height * 1000),
      signatures: [],
      type: 'ContractCallTx',
      contract_id: contract,
      function: fn,
      caller_id: caller,
      raw: { result: 'ok', returnType, arguments: args },
    });
  };
  const address = (value: string) => ({ type: 'address', value });
  const register = (code: string) =>
    tx('register_invitation_code', [{ type: 'list', value: [address(code)] }], {
      hash: `th_register_${code}`,
    });
  const redeem = (
    code: string,
    hash: string,
    invitee = INVITEE,
    returnType = 'ok',
  ) =>
    tx('redeem_invitation_code', [address(invitee)], {
      hash,
      caller: code,
      returnType,
    });
  const revoke = (
    code: string,
    hash: string,
    caller = INVITER,
    returnType = 'ok',
  ) =>
    tx('revoke_invitation_code', [address(code)], {
      hash,
      caller,
      returnType,
    });
  const timeOf = async (hash: string) =>
    new Date(
      Number(
        (await db.dataSource.getRepository(Tx).findOneByOrFail({ hash }))
          .micro_time,
      ),
    );

  // What the old indexer left behind: the row as the last call made it.
  const invitation = (code: string, state: Partial<Invitation> = {}) =>
    db.dataSource.getRepository(Invitation).save({
      tx_hash: `th_register_${code}`,
      block_height: 1000,
      sender_address: INVITER,
      receiver_address: code,
      amount: '1',
      ...state,
    });
  const claimedBy = async (hash: string, invitee = INVITEE) => ({
    status: 'claimed',
    invitee_address: invitee,
    claim_tx_hash: hash,
    status_updated_at: await timeOf(hash),
  });

  const repair = async () => {
    const queryRunner = db.dataSource.createQueryRunner();
    try {
      await new RepairInvitationsFromRevertedCalls1718900000047().up(
        queryRunner,
      );
    } finally {
      await queryRunner.release();
    }
  };
  const row = (code: string) =>
    db.dataSource
      .getRepository(Invitation)
      .findOneByOrFail({ receiver_address: code });

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Invitation, Tx],
      migrations: [],
    });
    await db.dataSource.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query(
      'TRUNCATE invitations, txs RESTART IDENTITY CASCADE',
    );
  });

  it('points a claim back at the successful redeem after a revert overwrote it', async () => {
    await register('ak_code');
    await redeem('ak_code', 'th_ok');
    await redeem('ak_code', 'th_revert', 'ak_other', 'revert');
    await invitation('ak_code', await claimedBy('th_revert', 'ak_other'));

    await repair();

    expect(await row('ak_code')).toMatchObject({
      ...(await claimedBy('th_ok')),
      revoke_tx_hash: null,
    });
  });

  it('returns a code to pending when its only redeem reverted', async () => {
    await register('ak_code');
    await redeem('ak_code', 'th_revert', INVITEE, 'revert');
    await invitation('ak_code', await claimedBy('th_revert'));

    await repair();

    expect(await row('ak_code')).toMatchObject({
      status: 'pending',
      invitee_address: null,
      claim_tx_hash: null,
      revoke_tx_hash: null,
      status_updated_at: null,
    });
  });

  it('undoes a reverted revoke of a claimed code by a stranger', async () => {
    await register('ak_code');
    await redeem('ak_code', 'th_ok');
    await revoke('ak_code', 'th_revert', STRANGER, 'revert');
    await invitation('ak_code', {
      ...(await claimedBy('th_ok')),
      status: 'revoked',
      invitee_address: null,
      revoke_tx_hash: 'th_revert',
      status_updated_at: await timeOf('th_revert'),
    });

    await repair();

    expect(await row('ak_code')).toMatchObject({
      ...(await claimedBy('th_ok')),
      revoke_tx_hash: null,
    });
  });

  it('keeps a real revoke when a later revoke of the same code reverted', async () => {
    await register('ak_code');
    await revoke('ak_code', 'th_ok');
    await revoke('ak_code', 'th_revert', INVITER, 'revert');
    await invitation('ak_code', {
      status: 'revoked',
      revoke_tx_hash: 'th_revert',
      status_updated_at: await timeOf('th_revert'),
    });

    await repair();

    expect(await row('ak_code')).toMatchObject({
      status: 'revoked',
      invitee_address: null,
      claim_tx_hash: null,
      revoke_tx_hash: 'th_ok',
      status_updated_at: await timeOf('th_ok'),
    });
  });

  it('ignores successful calls to another contract', async () => {
    await register('ak_code');
    await redeem('ak_code', 'th_revert', INVITEE, 'revert');
    await tx('redeem_invitation_code', [address(INVITEE)], {
      hash: 'th_elsewhere',
      caller: 'ak_code',
      contract: 'ct_other',
    });
    await invitation('ak_code', await claimedBy('th_revert'));

    await repair();

    expect(await row('ak_code')).toMatchObject({ status: 'pending' });
  });

  it('leaves rows that point only at successful calls, and is safe to rerun', async () => {
    await register('ak_claimed');
    await redeem('ak_claimed', 'th_claim');
    await register('ak_pending');
    await register('ak_bad');
    await redeem('ak_bad', 'th_revert', INVITEE, 'revert');
    // Deliberately off from the tx time, to show the row is not rewritten.
    await invitation('ak_claimed', {
      status: 'claimed',
      invitee_address: INVITEE,
      claim_tx_hash: 'th_claim',
      status_updated_at: new Date(1),
    });
    const untouched = await row('ak_claimed');
    await invitation('ak_pending');
    await invitation('ak_bad', await claimedBy('th_revert'));

    await repair();
    const afterFirst = await db.dataSource
      .getRepository(Invitation)
      .find({ order: { id: 'ASC' } });
    await repair();

    expect(await row('ak_claimed')).toEqual(untouched);
    expect(await row('ak_pending')).toMatchObject({ status: 'pending' });
    expect(await row('ak_bad')).toMatchObject({ status: 'pending' });
    expect(
      await db.dataSource
        .getRepository(Invitation)
        .find({ order: { id: 'ASC' } }),
    ).toEqual(afterFirst);
  });
});
