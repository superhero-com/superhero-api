import 'dotenv/config';
import { DataSource } from 'typeorm';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import { AnnouncementTarget } from '../entities/announcement-target.entity';
import { Announcement } from '../entities/announcement.entity';
import { AnnouncementService, CompletionResult } from './announcement.service';

/**
 * Announcements are pushed to every user, and several API replicas run the
 * scheduler. The claim protocol lives in SQL (FOR UPDATE SKIP LOCKED, claim
 * tokens, stale-claim release), so these specs run it against Postgres: no
 * announcement may be dispatched twice, none may be stranded, and the public
 * feed must never expose a targeted one.
 */

const d = process.env.DB_HOST ? describe : describe.skip;

const RESULT: CompletionResult = {
  recipientCount: 10,
  deliveredCount: 6,
  optedOutCount: 2,
  noChannelCount: 1,
  failedCount: 1,
};

d('AnnouncementService claim protocol (integration)', () => {
  let db: IsolatedDb;
  let ds: DataSource;
  let service: AnnouncementService;

  type Seed = {
    title?: string;
    due?: string; // SQL interval relative to now(), e.g. '-1 minute'
    processedAgo?: string;
    claimedAgo?: string;
    target_type?: 'all' | 'specific';
    feed_visible?: boolean;
  };

  async function seed(row: Seed = {}): Promise<number> {
    const [{ id }] = await ds.query(
      `INSERT INTO announcements
         (title, description, scheduled_at, processed_at, claimed_at,
          claim_token, target_type, feed_visible)
       VALUES ($1, 'body',
               now() + $2::interval,
               CASE WHEN $3::text IS NULL THEN NULL ELSE now() - $3::interval END,
               CASE WHEN $4::text IS NULL THEN NULL ELSE now() - $4::interval END,
               CASE WHEN $4::text IS NULL THEN NULL ELSE 'someone-else' END,
               $5, $6)
       RETURNING id`,
      [
        row.title ?? 'hello',
        row.due ?? '-1 minute',
        row.processedAgo ?? null,
        row.claimedAgo ?? null,
        row.target_type ?? 'all',
        row.feed_visible ?? true,
      ],
    );
    return id;
  }

  const load = async (id: number) =>
    (await ds.query('SELECT * FROM announcements WHERE id = $1', [id]))[0];

  /** Make a claim look as if its last heartbeat was `ago` back. */
  const age = (id: number, ago: string) =>
    ds.query(
      'UPDATE announcements SET claimed_at = now() - $2::interval WHERE id = $1',
      [id, ago],
    );

  beforeAll(async () => {
    db = await createIsolatedDatabase({
      migrations: [],
      entities: [Announcement, AnnouncementTarget],
    });
    // A stale-claim cutoff computed in Node would be off by the gap between
    // Node's zone and Postgres's; UTC+14 makes that gap real on CI and dev boxes.
    await db.dataSource.query(
      `ALTER DATABASE "${db.name}" SET TimeZone = 'Pacific/Kiritimati'`,
    );
    await db.dataSource.destroy();
    await db.dataSource.initialize();
    ds = db.dataSource;
    await ds.synchronize();
    service = new AnnouncementService(
      ds.getRepository(Announcement),
      ds.getRepository(AnnouncementTarget),
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await db.drop();
  }, 60_000);

  beforeEach(async () => {
    await ds.query(
      'TRUNCATE announcements, announcement_targets RESTART IDENTITY',
    );
  });

  describe('claiming', () => {
    it('gives each due announcement to exactly one of many concurrent claimers', async () => {
      const ids = await Promise.all([1, 2, 3, 4, 5].map(() => seed()));

      const claims = await Promise.all(
        Array.from({ length: 20 }, () => service.claimNextDue()),
      );

      const won = claims.filter((c): c is Announcement => c !== null);
      const byId = (a: number, b: number) => a - b;
      expect(won.map((c) => c.id).sort(byId)).toEqual(ids.sort(byId));
      expect(new Set(won.map((c) => c.claim_token)).size).toBe(5);
      for (const claim of won) {
        expect(await load(claim.id)).toMatchObject({
          claim_token: claim.claim_token,
          processed_at: null,
        });
      }
    });

    it('skips an announcement another replica is claiming right now instead of waiting to take it too', async () => {
      const older = await seed({ title: 'older', due: '-1 hour' });
      const newer = await seed({ title: 'newer', due: '-1 minute' });
      const peer = ds.createQueryRunner();
      await peer.connect();
      await peer.startTransaction();
      let ours: Promise<Announcement | null> | undefined;
      let timer: NodeJS.Timeout | undefined;
      try {
        // The peer's claim, uncommitted, so it still holds the row lock.
        const [peerClaim] = await peer.query(
          `WITH claim AS (
             UPDATE announcements SET claimed_at = now(), claim_token = 'peer'
              WHERE id = (SELECT id FROM announcements
                           WHERE processed_at IS NULL AND claimed_at IS NULL
                             AND scheduled_at <= now()
                           ORDER BY scheduled_at
                           FOR UPDATE SKIP LOCKED LIMIT 1)
             RETURNING id)
           SELECT id FROM claim`,
        );
        expect(peerClaim.id).toBe(older);

        ours = service.claimNextDue();
        const outcome = await Promise.race([
          ours.then((claim) => claim?.id),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 2000, 'blocked');
          }),
        ]);
        await peer.commitTransaction();

        expect(outcome).toBe(newer);
      } finally {
        clearTimeout(timer);
        if (peer.isTransactionActive) await peer.rollbackTransaction();
        await peer.release();
        await ours;
      }
      expect(await load(older)).toMatchObject({ claim_token: 'peer' });
    });

    it('takes the longest-due announcement first and skips future, finished and in-flight ones', async () => {
      await seed({ title: 'future', due: '1 hour' });
      await seed({
        title: 'finished',
        due: '-2 hours',
        processedAgo: '1 hour',
      });
      await seed({
        title: 'in flight',
        due: '-3 hours',
        claimedAgo: '1 minute',
      });
      await seed({ title: 'due recently', due: '-1 minute' });
      await seed({ title: 'due long ago', due: '-1 hour' });

      const first = await service.claimNextDue();
      const second = await service.claimNextDue();
      const third = await service.claimNextDue();

      expect([first?.title, second?.title, third]).toEqual([
        'due long ago',
        'due recently',
        null,
      ]);
    });
  });

  describe('completion', () => {
    it('records the outcome and finishes the announcement for good', async () => {
      await seed();
      const claim = (await service.claimNextDue())!;

      await expect(
        service.markCompleted(claim.id, claim.claim_token!, RESULT),
      ).resolves.toBe(true);

      expect(await load(claim.id)).toMatchObject({
        claimed_at: null,
        claim_token: null,
        recipient_count: 10,
        delivered_count: 6,
        opted_out_count: 2,
        no_channel_count: 1,
        failed_count: 1,
        error: null,
      });
      expect((await load(claim.id)).processed_at).not.toBeNull();
      expect(await service.claimNextDue()).toBeNull();
    });

    it('lets only the current owner finish a claim that was taken over', async () => {
      const id = await seed();
      const stalled = (await service.claimNextDue())!;
      await age(id, '10 minutes');
      await expect(service.releaseStuck(5 * 60_000)).resolves.toBe(1);
      const peer = (await service.claimNextDue())!;
      expect(peer.id).toBe(id);
      expect(peer.claim_token).not.toBe(stalled.claim_token);

      // The stalled replica wakes up and tries every write it could make.
      await expect(
        service.heartbeatClaim(id, stalled.claim_token!),
      ).resolves.toBe(false);
      await expect(
        service.releaseClaim(id, stalled.claim_token!),
      ).resolves.toBe(0);
      await expect(
        service.markCompleted(id, stalled.claim_token!, {
          ...RESULT,
          failedCount: 9,
        }),
      ).resolves.toBe(false);

      expect(await load(id)).toMatchObject({
        claim_token: peer.claim_token,
        processed_at: null,
        attempt_count: 0,
      });
      await expect(
        service.markCompleted(id, peer.claim_token!, RESULT),
      ).resolves.toBe(true);
      expect(await load(id)).toMatchObject({ failed_count: 1 });
    });
  });

  describe('crash recovery', () => {
    it('returns a claim whose owner stopped heartbeating, and only that one', async () => {
      const crashed = await seed({ title: 'crashed' });
      const busy = await seed({ title: 'busy' });
      const done = await seed({ title: 'done' });
      const claims = [
        (await service.claimNextDue())!,
        (await service.claimNextDue())!,
        (await service.claimNextDue())!,
      ];
      await service.markCompleted(done, claims[2].claim_token!, RESULT);
      await age(crashed, '6 minutes');
      await age(busy, '4 minutes');

      await expect(service.releaseStuck(5 * 60_000)).resolves.toBe(1);

      expect(await load(crashed)).toMatchObject({
        claimed_at: null,
        claim_token: null,
      });
      expect(await load(busy)).toMatchObject({
        claim_token: claims[1].claim_token,
      });
      expect((await load(done)).processed_at).not.toBeNull();
      expect((await service.claimNextDue())?.id).toBe(crashed);
    });

    it('does not release a slow dispatch that keeps heartbeating', async () => {
      const id = await seed();
      const claim = (await service.claimNextDue())!;
      await age(id, '10 minutes');

      await expect(
        service.heartbeatClaim(id, claim.claim_token!),
      ).resolves.toBe(true);
      await expect(service.releaseStuck(5 * 60_000)).resolves.toBe(0);

      expect(await load(id)).toMatchObject({ claim_token: claim.claim_token });
    });

    it('cannot heartbeat an announcement that is already finished', async () => {
      const id = await seed();
      const claim = (await service.claimNextDue())!;
      await service.markCompleted(id, claim.claim_token!, RESULT);

      await expect(
        service.heartbeatClaim(id, claim.claim_token!),
      ).resolves.toBe(false);
    });

    it('counts each released attempt and retries with a fresh claim', async () => {
      const id = await seed();

      const first = (await service.claimNextDue())!;
      await expect(service.releaseClaim(id, first.claim_token!)).resolves.toBe(
        1,
      );
      const second = (await service.claimNextDue())!;
      await expect(service.releaseClaim(id, second.claim_token!)).resolves.toBe(
        2,
      );

      expect(second.id).toBe(id);
      expect(second.claim_token).not.toBe(first.claim_token);
      expect(await load(id)).toMatchObject({
        attempt_count: 2,
        claimed_at: null,
      });
    });

    it('finishes a poisoned announcement, whoever holds it, so it is never retried', async () => {
      const id = await seed();
      await service.claimNextDue();

      await service.markPoisoned(id, 'template failed to render');

      expect(await load(id)).toMatchObject({
        claimed_at: null,
        claim_token: null,
        recipient_count: 0,
        delivered_count: 0,
        error: 'template failed to render',
      });
      expect((await load(id)).processed_at).not.toBeNull();
      expect(await service.claimNextDue()).toBeNull();
      await expect(service.releaseStuck(0)).resolves.toBe(0);
    });
  });

  describe('public feed', () => {
    it('lists only sent, feed-visible broadcasts, newest first, page by page', async () => {
      await seed({ title: 'old', processedAgo: '3 hours' });
      await seed({ title: 'newest', processedAgo: '1 hour' });
      await seed({ title: 'middle', processedAgo: '2 hours' });
      await seed({
        title: 'push only',
        processedAgo: '10 minutes',
        feed_visible: false,
      });
      await seed({
        title: 'targeted',
        processedAgo: '5 minutes',
        target_type: 'specific',
      });
      await seed({ title: 'not sent yet', due: '-1 minute' });
      await seed({ title: 'scheduled', due: '1 day' });

      const page1 = await service.listPublic(1, 2);
      const page2 = await service.listPublic(2, 2);
      const page3 = await service.listPublic(3, 2);

      expect(page1.map((a) => a.title)).toEqual(['newest', 'middle']);
      expect(page2.map((a) => a.title)).toEqual(['old']);
      expect(page3).toEqual([]);
    });

    it('returns the recipients of a targeted announcement and no one else', async () => {
      const targeted = await seed({ target_type: 'specific' });
      const other = await seed({ target_type: 'specific' });
      await ds.getRepository(AnnouncementTarget).insert([
        { announcement_id: targeted, address: 'ak_alice' },
        { announcement_id: targeted, address: 'ak_bob' },
        { announcement_id: other, address: 'ak_carol' },
      ]);

      const recipients = await service.addressesFor(targeted);

      expect(recipients.sort()).toEqual(['ak_alice', 'ak_bob']);
      await expect(service.addressesFor(9999)).resolves.toEqual([]);
    });
  });
});
