import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Account } from '@/account/entities/account.entity';
import { RoomMembership } from '../entities/room-membership.entity';
import { RoomRetiredPubkey } from '../entities/room-retired-pubkey.entity';
import { IdentityService } from './identity.service';
import { IdentityBackfillService } from './identity-backfill.service';
import tgrConfig from '../config/tgr.config';

// nostr-tools/nip19 mocked (see identity.service.spec.ts).
const HEX = 'a'.repeat(64);
const NPUB = 'npub1valid';

jest.mock('nostr-tools/nip19', () => ({
  decode: (value: string) => {
    if (value === NPUB) return { type: 'npub', data: 'a'.repeat(64) };
    throw new Error('invalid bech32');
  },
}));

const PROVIDER = 'nostr';
const LINKED_HEX = 'ak_linked_hex';
const LINKED_NPUB = 'ak_linked_npub';
const NO_NOSTR = 'ak_no_nostr';
const MALFORMED = 'ak_malformed';

describe('IdentityBackfillService (Task 05)', () => {
  let backfill: IdentityBackfillService;
  let identity: IdentityService;
  let accountRepo: { find: jest.Mock };
  let membershipRepo: {
    query: jest.Mock;
    metadata: { tableName: string };
    createQueryBuilder: jest.Mock;
  };
  let memberQb: {
    innerJoin: jest.Mock;
    select: jest.Mock;
    addSelect: jest.Mock;
    where: jest.Mock;
    groupBy: jest.Mock;
    orderBy: jest.Mock;
    limit: jest.Mock;
    getRawMany: jest.Mock;
  };

  beforeEach(async () => {
    memberQb = {
      innerJoin: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([]),
    };
    accountRepo = { find: jest.fn().mockResolvedValue([]) };
    membershipRepo = {
      query: jest.fn().mockResolvedValue([]),
      metadata: { tableName: 'room_membership' },
      createQueryBuilder: jest.fn().mockReturnValue(memberQb),
    };

    // Real IdentityService so setCacheEntry/clearCacheEntry/provider behave for
    // real; its repos are stubbed (the backfill drives all writes).
    const moduleRef = await Test.createTestingModule({
      providers: [
        IdentityBackfillService,
        IdentityService,
        { provide: getRepositoryToken(Account), useValue: accountRepo },
        {
          provide: getRepositoryToken(RoomMembership),
          useValue: membershipRepo,
        },
        {
          provide: getRepositoryToken(RoomRetiredPubkey),
          useValue: { metadata: { tableName: 'room_retired_pubkey' } },
        },
        {
          provide: tgrConfig.KEY,
          useValue: { nostrLinkProvider: PROVIDER, backfillBatchSize: 200 },
        },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();

    backfill = moduleRef.get(IdentityBackfillService);
    identity = moduleRef.get(IdentityService);
  });

  /** Params of each `IdentityService.setMemberPubkey` statement the backfill ran. */
  const pubkeyWrites = () =>
    membershipRepo.query.mock.calls.map(([, params]) => params);

  it('resolves linked holders (hex + npub), leaves unlinked/malformed null', async () => {
    memberQb.getRawMany.mockResolvedValueOnce([
      { member_address: LINKED_HEX, pubkeys: [null] },
      { member_address: LINKED_NPUB, pubkeys: [null] },
      { member_address: NO_NOSTR, pubkeys: [HEX] },
      { member_address: MALFORMED, pubkeys: [HEX] },
    ]);
    accountRepo.find.mockResolvedValueOnce([
      { address: LINKED_HEX, links: { [PROVIDER]: HEX } },
      { address: LINKED_NPUB, links: { [PROVIDER]: NPUB } },
      { address: NO_NOSTR, links: { x: 'x:foo' } },
      { address: MALFORMED, links: { [PROVIDER]: 'deadbeef' } },
    ]);

    const result = await backfill.run();

    expect(result).toEqual({ scanned: 4, linked: 2, unlinked: 2 });

    // Linked holders get their hex written; unlinked & malformed are nulled
    // (invariant), never the malformed value. Params: [member_address, pubkey].
    expect(pubkeyWrites()).toEqual([
      [LINKED_HEX, HEX],
      [LINKED_NPUB, HEX],
      [NO_NOSTR, null],
      [MALFORMED, null],
    ]);

    // Cache seeded for the two linked holders.
    expect(identity.cacheSize).toBe(2);
    expect(await identity.getPubkeyForAddress(LINKED_HEX)).toBe(HEX);
  });

  it('writes only the members whose rows hold another key', async () => {
    const OTHER = 'b'.repeat(64);
    memberQb.getRawMany.mockResolvedValueOnce([
      { member_address: LINKED_HEX, pubkeys: [HEX, OTHER] },
      { member_address: LINKED_NPUB, pubkeys: [HEX] },
      { member_address: NO_NOSTR, pubkeys: [null] },
      { member_address: MALFORMED, pubkeys: [HEX, null] },
    ]);
    accountRepo.find.mockResolvedValueOnce([
      { address: LINKED_HEX, links: { [PROVIDER]: HEX } },
      { address: LINKED_NPUB, links: { [PROVIDER]: NPUB } },
      { address: MALFORMED, links: { [PROVIDER]: 'deadbeef' } },
    ]);

    await expect(backfill.run()).resolves.toEqual({
      scanned: 4,
      linked: 2,
      unlinked: 2,
    });

    expect(pubkeyWrites()).toEqual([
      [LINKED_HEX, HEX],
      [MALFORMED, null],
    ]);
    // The boot still seeds the cache for members it doesn't write.
    expect(identity.cacheSize).toBe(2);
  });

  it('is cursor-batched: pages until a short batch and never writes eligibility/relay_state', async () => {
    // batchSize 2 → two full pages then a short page ends the loop.
    memberQb.getRawMany
      .mockResolvedValueOnce([
        { member_address: 'ak_a', pubkeys: [HEX] },
        { member_address: 'ak_b', pubkeys: [HEX] },
      ])
      .mockResolvedValueOnce([
        { member_address: 'ak_c', pubkeys: [HEX] },
        { member_address: 'ak_d', pubkeys: [HEX] },
      ])
      .mockResolvedValueOnce([{ member_address: 'ak_e', pubkeys: [HEX] }]);
    accountRepo.find.mockResolvedValue([]); // all unlinked

    const result = await backfill.run({ batchSize: 2 });

    expect(result.scanned).toBe(5);
    expect(result.unlinked).toBe(5);
    // 3 page queries (2,2,1) — the short final page stops the loop.
    expect(memberQb.getRawMany).toHaveBeenCalledTimes(3);
    // Cursor advanced: the 2nd page query filtered on the last addr of page 1.
    expect(memberQb.where).toHaveBeenCalledWith('m.member_address > :cursor', {
      cursor: '',
    });
    expect(memberQb.where).toHaveBeenCalledWith('m.member_address > :cursor', {
      cursor: 'ak_b',
    });
    expect(memberQb.where).toHaveBeenCalledWith('m.member_address > :cursor', {
      cursor: 'ak_d',
    });
    // This service only ever writes member_pubkey (no extra column params).
    expect(pubkeyWrites()).toEqual(
      ['ak_a', 'ak_b', 'ak_c', 'ak_d', 'ak_e'].map((a) => [a, null]),
    );
  });
});
