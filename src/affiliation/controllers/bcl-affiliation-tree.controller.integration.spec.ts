import 'dotenv/config';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { Invitation } from '../entities/invitation.entity';
import { AffiliationAnalyticsGuard } from '../guards/affiliation-analytics.guard';
import { BclAffiliationTreeService } from '../services/bcl-affiliation-tree.service';
import { BclAffiliationTreeController } from './bcl-affiliation-tree.controller';

const d = process.env.DB_HOST ? describe : describe.skip;

d('/bcl-affiliation/tree (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;
  let serial = 0;

  const tree = async () =>
    (
      await request(app.getHttpServer())
        .get('/bcl-affiliation/tree')
        .expect(200)
    ).body;

  /** Registers one invitation per entry: an invitee claimed it, `null` did not. */
  const invite = (
    sender_address: string,
    invitees: (string | null)[],
    fields: Partial<Invitation> = {},
  ) =>
    db.dataSource.getRepository(Invitation).insert(
      invitees.map((invitee_address) => ({
        tx_hash: 'th_register',
        block_height: 1,
        sender_address,
        receiver_address: `ak_temporary${++serial}`,
        invitee_address,
        amount: '1.5',
        status: invitee_address ? 'claimed' : 'pending',
        ...fields,
      })),
    );

  /** Registered, claimed, revoked, pending, AE that arrived, received. */
  const card = (address: string, ...counts: number[]) => ({
    address,
    total_invitation_count: counts[0],
    total_claimed_invitation_count: counts[1],
    total_revoked_invitation_count: counts[2],
    total_pending_invitation_count: counts[3],
    total_amount_ae: counts[4],
    total_received_invitation_count: counts[5],
  });

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      entities: [Invitation],
      migrations: [],
    });
    await db.dataSource.synchronize();
    const module = await Test.createTestingModule({
      controllers: [BclAffiliationTreeController],
      providers: [
        BclAffiliationTreeService,
        {
          provide: getRepositoryToken(Invitation),
          useValue: db.dataSource.getRepository(Invitation),
        },
      ],
    })
      .overrideGuard(AffiliationAnalyticsGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await db.dataSource.query('TRUNCATE invitations');
  });

  it('counts every invitation, but only the AE that reached an invitee', async () => {
    await invite('ak_a', ['ak_x', 'ak_y', null, null, null]);
    await invite('ak_a', [null], { status: 'revoked' });

    const { items, meta } = await tree();

    expect(items).toEqual([
      {
        sender_address: 'ak_a',
        sender: card('ak_a', 6, 2, 1, 3, 3, 0),
        invitees: expect.arrayContaining([
          card('ak_x', 0, 0, 0, 0, 0, 1),
          card('ak_y', 0, 0, 0, 0, 0, 1),
        ]),
        amount: 3,
      },
    ]);
    expect(items[0].invitees).toHaveLength(2);
    expect(meta).toEqual({
      unique_inviters: 1,
      unique_invitees: 2,
      total_registered: 6,
      total_redeemed: 2,
      total_revoked: 1,
      total_amount_ae: 3,
    });
  });

  it('includes an inviter nobody has answered yet', async () => {
    await invite('ak_a', [null]);

    const { items, meta } = await tree();

    expect(items).toEqual([
      {
        sender_address: 'ak_a',
        sender: card('ak_a', 1, 0, 0, 1, 0, 0),
        invitees: [],
        amount: 0,
      },
    ]);
    expect(meta).toMatchObject({ unique_inviters: 1, total_registered: 1 });
  });

  it('shows an invitee who also invites with the same numbers in both places', async () => {
    await invite('ak_a', ['ak_b', 'ak_b']);
    await invite('ak_b', ['ak_c', null], { amount: '2' });

    const { items } = await tree();

    const b = card('ak_b', 2, 1, 0, 1, 2, 2);
    expect(items).toHaveLength(2);
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sender_address: 'ak_a', invitees: [b] }),
        expect.objectContaining({ sender_address: 'ak_b', sender: b }),
      ]),
    );
  });

  it('is empty without invitations', async () => {
    const { items, meta } = await tree();

    expect(items).toEqual([]);
    expect(new Set(Object.values(meta))).toEqual(new Set([0]));
  });
});
