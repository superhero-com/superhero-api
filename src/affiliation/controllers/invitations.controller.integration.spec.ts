import 'dotenv/config';
import { encode, Encoding } from '@aeternity/aepp-sdk';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Account } from '@/account/entities/account.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { repositories, startHttpApp } from '@/test/harness/http';
import { Invitation } from '../entities/invitation.entity';
import { InvitationsController } from './invitations.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

const [alice, bob, carol] = [1, 2, 3].map((id) =>
  encode(Buffer.alloc(32, id), Encoding.AccountAddress),
);

d('GET /invitations (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;

  const http = (query: string) =>
    request(app.getHttpServer()).get(`/invitations?${query}`);
  const list = async (query = '') => (await http(query).expect(200)).body;
  const hashes = async (query = '') =>
    (await list(query)).items.map(({ tx_hash }) => tx_hash);

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Invitation, Account],
      migrations: [],
    });
    await db.dataSource.synchronize();
    await db.dataSource.getRepository(Account).insert([
      { address: alice, chain_name: 'alice.chain' },
      { address: carol, chain_name: 'carol.chain' },
    ]);
    const at = (day: number) => new Date(Date.UTC(2026, 0, day));
    await db.dataSource.getRepository(Invitation).insert(
      [
        {
          tx_hash: 'th_claimed',
          sender_address: alice,
          amount: '20',
          status: 'claimed',
          invitee_address: carol,
          claim_tx_hash: 'th_claim',
          status_updated_at: at(5),
          created_at: at(1),
        },
        {
          tx_hash: 'th_revoked',
          sender_address: alice,
          amount: '100',
          status: 'revoked',
          revoke_tx_hash: 'th_revoke',
          status_updated_at: at(6),
          created_at: at(2),
        },
        {
          tx_hash: 'th_pending',
          sender_address: bob,
          amount: '9.5',
          created_at: at(3),
        },
      ].map((row) => ({
        block_height: 1,
        receiver_address: `ak_temporary_${row.tx_hash}`,
        ...row,
      })),
    );
    app = await startHttpApp({
      controllers: [InvitationsController],
      providers: repositories(db.dataSource, Invitation),
    });
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.drop();
  }, 60_000);

  it('tells who claimed an invitation, and when', async () => {
    const { items } = await list();

    expect(items).toMatchObject([
      {
        tx_hash: 'th_revoked',
        claimed: false,
        claimer_address: null,
        claimed_at: null,
        claim_tx_hash: null,
        revoke_tx_hash: 'th_revoke',
      },
      {
        tx_hash: 'th_claimed',
        claimed: true,
        claimer_address: carol,
        claimed_at: items[1].status_updated_at,
        claim_tx_hash: 'th_claim',
      },
      {
        tx_hash: 'th_pending',
        claimed: false,
        claimer_address: null,
        claimed_at: null,
        claim_tx_hash: null,
      },
    ]);
    expect(items[1].claimed_at).toEqual(expect.any(String));
  });

  it('comes with the accounts of both sides when they are known', async () => {
    const [, claimed, pending] = (await list()).items;

    expect(claimed.sender).toMatchObject({ chain_name: 'alice.chain' });
    expect(claimed.invitee).toMatchObject({ chain_name: 'carol.chain' });
    expect(pending).toMatchObject({ sender: null, invitee: null });
  });

  it('sorts by amount, largest first, or as requested', async () => {
    expect(await hashes()).toEqual(['th_revoked', 'th_claimed', 'th_pending']);
    expect(await hashes('order_direction=ASC')).toEqual([
      'th_pending',
      'th_claimed',
      'th_revoked',
    ]);
    expect(await hashes('order_by=created_at')).toEqual([
      'th_pending',
      'th_revoked',
      'th_claimed',
    ]);
  });

  it('serves each of many equal invitations once, and an empty amount as zero', async () => {
    const invitations = db.dataSource.getRepository(Invitation);
    const extra = Array.from({ length: 40 }, (_, i) => ({
      tx_hash: `th_equal_${i}`,
      block_height: 1,
      amount: i ? '1' : '',
      sender_address: carol,
      receiver_address: `ak_equal_${i}`,
      created_at: new Date(Date.UTC(2026, 0, 4)),
    }));
    await invitations.insert(extra);
    // Moves half of the rows, so that the stored order is not that of the ids.
    await db.dataSource.query(
      `UPDATE invitations SET block_height = 2 WHERE id % 2 = 0 AND sender_address = $1`,
      [carol],
    );
    try {
      for (const field of ['amount', 'created_at']) {
        const pages: string[] = [];
        for (let page = 1; page <= 9; page++) {
          pages.push(
            ...(await hashes(`order_by=${field}&limit=5&page=${page}`)),
          );
        }
        expect(new Set(pages).size).toBe(43);
      }
      expect((await hashes()).at(-1)).toBe('th_equal_0');
      expect((await hashes('order_direction=ASC'))[0]).toBe('th_equal_0');
    } finally {
      await invitations.delete({ sender_address: carol });
    }
  });

  it('narrows to the invitations of one sender', async () => {
    expect(await hashes(`inviter=${alice}`)).toEqual([
      'th_revoked',
      'th_claimed',
    ]);
    expect(await hashes(`inviter=${carol}`)).toEqual([]);
  });

  it('serves pages of 100 by default', async () => {
    expect((await list()).meta).toMatchObject({
      currentPage: 1,
      itemsPerPage: 100,
      totalItems: 3,
    });
    expect(await hashes('page=2&limit=1')).toEqual(['th_claimed']);
  });

  it.each([
    ['page=0', 'Page must be greater than or equal to 1'],
    ['limit=0', 'Limit must be between 1 and 100'],
    ['limit=101', 'Limit must be between 1 and 100'],
    ['order_by=status', 'Invalid order_by value: status'],
    ['order_direction=down', 'Invalid order_direction value: down'],
    ['inviter=alice', 'inviter must be a valid account address'],
  ])('refuses %s', async (query, message) => {
    expect((await http(query).expect(400)).body.message).toBe(message);
  });
});
