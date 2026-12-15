import 'dotenv/config';
import { MemoryAccount } from '@aeternity/aepp-sdk';
import { Repository } from 'typeorm';
import { createIsolatedSchema, IsolatedSchema } from '@/test/harness/db';
import { DeviceChallenge } from '../entities/device-challenge.entity';
import notificationsConfig from '../notifications.config';
import { buildFeedSessionMessage } from '../notifications.constants';
import { DeviceChallengeService } from './device-challenge.service';

const d = process.env.DB_HOST ? describe : describe.skip;

d('DeviceChallengeService (integration)', () => {
  let db: IsolatedSchema;
  let repo: Repository<DeviceChallenge>;
  let service: DeviceChallengeService;

  beforeAll(async () => {
    db = await createIsolatedSchema({ entities: [DeviceChallenge] });
    repo = db.dataSource.getRepository(DeviceChallenge);
    // The real config, so a cap with a default would be enforced here too.
    service = new DeviceChallengeService(repo, notificationsConfig());
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  beforeEach(async () => {
    await repo.clear();
  });

  it('lets the owner sign in however many challenges others request for the address', async () => {
    const owner = MemoryAccount.generate();
    const othersRequest = async () => {
      for (let i = 0; i < 20; i++) await service.issue(owner.address);
    };

    await othersRequest();
    const { nonce } = await service.issue(owner.address);
    await othersRequest();

    const message = buildFeedSessionMessage(owner.address, nonce);
    const signature = Buffer.from(await owner.signMessage(message)).toString(
      'hex',
    );
    await service.verifyAndConsumeForSession(nonce, owner.address, signature);
  });

  it('cleanupExpired deletes expired challenges, consumed or not, and keeps live ones', async () => {
    const past = new Date(Date.now() - 60_000);
    await repo.save([
      {
        nonce: 'expired',
        address: 'ak_a',
        expires_at: past,
        consumed_at: null,
      },
      {
        nonce: 'expired-consumed',
        address: 'ak_a',
        expires_at: past,
        consumed_at: past,
      },
      {
        nonce: 'live',
        address: 'ak_a',
        expires_at: new Date(Date.now() + 300_000),
        consumed_at: null,
      },
    ]);

    await service.cleanupExpired();

    expect((await repo.find()).map((c) => c.nonce)).toEqual(['live']);
  });
});
