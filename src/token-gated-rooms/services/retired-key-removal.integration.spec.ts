import 'dotenv/config';
import { getQueueToken } from '@nestjs/bull';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BigNumber } from 'bignumber.js';
import { EntityTarget, ObjectLiteral, Repository } from 'typeorm';
import { createIsolatedSchema, IsolatedSchema } from '@/test/harness/db';
import { Account } from '@/account/entities/account.entity';
import { Token } from '@/tokens/entities/token.entity';
import tgrConfig from '../config/tgr.config';
import { CommunityRoom } from '../entities/community-room.entity';
import { RoomMembership } from '../entities/room-membership.entity';
import { RoomRetiredPubkey } from '../entities/room-retired-pubkey.entity';
import { TokenBalance } from '../entities/token-balance.entity';
import {
  TGR_BALANCE_CHANGED,
  TGR_LINK_CHANGED,
  TGR_PUBLISH_ACK,
} from '../events';
import { NIP29_KIND } from '../nostr/nip29';
import { RELAY_WRITER } from '../nostr/relay-writer.contract';
import { PUBLISH_NIP29_QUEUE } from '../queues/publish-nip29.processor';
import type { PublishNip29Job } from '../queues/publish-nip29.types';
import { EligibilityService } from './eligibility.service';
import { IdentityService } from './identity.service';
import { MembershipSyncService } from './membership-sync.service';
import { RoomAdminsService } from './room-admins.service';

// The real module pulls @noble/* ESM that ts-jest cannot transform; the links
// below are hex, so it is never called.
jest.mock('nostr-tools/nip19', () => ({
  decode: () => {
    throw new Error('invalid bech32');
  },
}));

const d = process.env.DB_HOST ? describe : describe.skip;

const SALE = 'ct_int_retired_sale';
const TOKEN = 'ct_int_retired_token';
const MEMBER = 'ak_int_retired_member';
const OLD_KEY = '1'.repeat(64);
const NEW_KEY = '2'.repeat(64);
const ENTITIES = [
  Account,
  Token,
  CommunityRoom,
  RoomMembership,
  RoomRetiredPubkey,
  TokenBalance,
];

/**
 * The stale-seat exploit end to end: a holder relinks or unlinks their nostr key,
 * then sells. Driven only through the module's events, with the real services on
 * Postgres; the relay side is the captured publish queue.
 */
d('a replaced nostr key loses its room seat (integration)', () => {
  let db: IsolatedSchema;
  let moduleRef: TestingModule;
  let emitter: EventEmitter2;
  const jobs: PublishNip29Job[] = [];

  const repo = <T extends ObjectLiteral>(
    entity: EntityTarget<T>,
  ): Repository<T> => db.dataSource.getRepository(entity);

  beforeAll(async () => {
    db = await createIsolatedSchema({ entities: ENTITIES });
    moduleRef = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot()],
      providers: [
        IdentityService,
        EligibilityService,
        MembershipSyncService,
        SchedulerRegistry,
        ...ENTITIES.map((entity) => ({
          provide: getRepositoryToken(entity),
          useValue: repo(entity),
        })),
        {
          provide: getQueueToken(PUBLISH_NIP29_QUEUE),
          useValue: { add: async (job: PublishNip29Job) => jobs.push(job) },
        },
        {
          provide: RELAY_WRITER,
          useValue: { pubkey: 'f'.repeat(64), isHealthy: () => true },
        },
        {
          provide: RoomAdminsService,
          useValue: { isConfiguredAdmin: () => false },
        },
        {
          provide: tgrConfig.KEY,
          useValue: {
            nostrLinkProvider: 'nostr',
            // Only has to look configured: publishes stop at the queue.
            nostrRelayUrl: 'ws://127.0.0.1:1',
            nostrBotNsec: 'nsec-unused',
            reconcileBatchSize: 100,
            // Keeps membership-sync's pending scan from firing mid-test.
            reconcileIntervalSec: 86_400,
            publishMaxRetries: 1,
          },
        },
      ],
    }).compile();
    // init() registers the @OnEvent handlers on the event bus.
    await moduleRef.init();
    emitter = moduleRef.get(EventEmitter2);
  }, 60_000);

  afterAll(async () => {
    await moduleRef?.close();
    await db?.drop();
  }, 60_000);

  beforeEach(async () => {
    for (const entity of ENTITIES) {
      await repo(entity).clear();
    }
    moduleRef.get(IdentityService).clearCacheEntry(MEMBER);
    jobs.length = 0;
  });

  const jobKey = (job: PublishNip29Job) =>
    job.template.tags.find((tag) => tag[0] === 'p')?.[1];
  const queuedCount = (kind: number, pubkey: string) =>
    jobs.filter((job) => job.template.kind === kind && jobKey(job) === pubkey)
      .length;
  const queued = (kind: number, pubkey: string) =>
    queuedCount(kind, pubkey) > 0;

  async function waitForJob(kind: number, pubkey: string): Promise<void> {
    for (let i = 0; i < 200 && !queued(kind, pubkey); i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(queued(kind, pubkey)).toBe(true);
  }

  const membership = () =>
    repo(RoomMembership).findOneByOrFail({
      sale_address: SALE,
      member_address: MEMBER,
    });

  async function setBalance(balance: string): Promise<void> {
    await repo(TokenBalance).save({
      token_address: TOKEN,
      holder_address: MEMBER,
      balance: new BigNumber(balance) as any,
    });
    await emitter.emitAsync(TGR_BALANCE_CHANGED, {
      tokenAddress: TOKEN,
      holderAddress: MEMBER,
    });
  }

  async function setLink(pubkey: string | null): Promise<void> {
    await repo(Account).update(
      { address: MEMBER },
      { links: pubkey ? { nostr: pubkey } : {} },
    );
    await emitter.emitAsync(TGR_LINK_CHANGED, { address: MEMBER });
  }

  /** The relay accepted a publish. */
  async function ack(kind: number, pubkey: string): Promise<void> {
    await emitter.emitAsync(TGR_PUBLISH_ACK, {
      saleAddress: SALE,
      kind,
      pubkey,
      ok: true,
    });
  }

  /** A linked holder whose 9000 the relay accepted. */
  async function seedSeatedMember(moderators: string[] = []): Promise<void> {
    await repo(Token).save({
      sale_address: SALE,
      address: TOKEN,
      name: 'Retired key',
      symbol: 'RTK',
      nostr_group_id: SALE,
      room_id: SALE,
      has_nostr_room: true,
      nostr_room_state: 'created',
    });
    await repo(CommunityRoom).save({
      sale_address: SALE,
      token_address: TOKEN,
      symbol: 'RTK',
      owner_address: 'ak_int_retired_owner',
      min_token_threshold: new BigNumber(100),
      is_private: true,
      is_community: true,
      moderators,
      muted: [],
      deleted: false,
      state_synced_at: new Date(),
    });
    await repo(Account).save({ address: MEMBER, links: { nostr: OLD_KEY } });
    await setBalance('5000');
    await waitForJob(NIP29_KIND.PUT_USER, OLD_KEY);
    await ack(NIP29_KIND.PUT_USER, OLD_KEY);
    expect(await membership()).toMatchObject({ relay_state: 'added' });
    jobs.length = 0;
  }

  it('relink, then sell: the old key and the new key are both removed', async () => {
    await seedSeatedMember();

    await setLink(NEW_KEY);
    await waitForJob(NIP29_KIND.REMOVE_USER, OLD_KEY);
    await setBalance('0');
    await waitForJob(NIP29_KIND.REMOVE_USER, NEW_KEY);

    expect(queued(NIP29_KIND.PUT_USER, OLD_KEY)).toBe(false);
    expect(await membership()).toMatchObject({
      eligible: false,
      member_pubkey: NEW_KEY,
    });
  }, 30_000);

  it('unlink, then sell: the old key is removed and stays recorded as retired', async () => {
    await seedSeatedMember();

    await setLink(null);
    await waitForJob(NIP29_KIND.REMOVE_USER, OLD_KEY);
    await setBalance('0');

    expect(queued(NIP29_KIND.PUT_USER, OLD_KEY)).toBe(false);
    expect(await membership()).toMatchObject({
      eligible: false,
      member_pubkey: null,
    });
    expect(
      await repo(RoomRetiredPubkey).findOneBy({
        sale_address: SALE,
        pubkey: OLD_KEY,
      }),
    ).not.toBeNull();
  }, 30_000);

  it.each([
    ['a holder', [], '5000'],
    ['a moderator below the threshold', [MEMBER], '50'],
  ])(
    'relink to a new key and back: %s keeps the seat, even when the first 9001 lands last',
    async (_who, moderators, balance) => {
      await seedSeatedMember(moderators);
      await setBalance(balance);
      expect(await membership()).toMatchObject({ relay_state: 'added' });

      await setLink(NEW_KEY);
      await waitForJob(NIP29_KIND.REMOVE_USER, OLD_KEY);
      await waitForJob(NIP29_KIND.PUT_USER, NEW_KEY);
      await setLink(OLD_KEY);
      await waitForJob(NIP29_KIND.REMOVE_USER, NEW_KEY);
      await waitForJob(NIP29_KIND.PUT_USER, OLD_KEY);

      // The relay ran the 9000 for the old key before its first 9001.
      await ack(NIP29_KIND.PUT_USER, OLD_KEY);
      await ack(NIP29_KIND.REMOVE_USER, OLD_KEY);

      expect(queuedCount(NIP29_KIND.PUT_USER, OLD_KEY)).toBe(2);
      expect(await membership()).toMatchObject({
        member_pubkey: OLD_KEY,
        relay_state: 'pending_add',
      });
      await ack(NIP29_KIND.PUT_USER, OLD_KEY);
      expect(await membership()).toMatchObject({ relay_state: 'added' });
    },
    30_000,
  );
});
