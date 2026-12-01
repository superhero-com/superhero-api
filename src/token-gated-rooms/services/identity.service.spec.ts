import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Account } from '@/account/entities/account.entity';
import { RoomMembership } from '../entities/room-membership.entity';
import { RoomRetiredPubkey } from '../entities/room-retired-pubkey.entity';
import { IdentityService } from './identity.service';
import { TGR_LINK_CHANGED, TGR_PUBKEY_RETIRED } from '../events';
import tgrConfig from '../config/tgr.config';

// nostr-tools/nip19 is mocked (real module pulls in @noble/* ESM, untransformable
// by ts-jest). Map one known npub ↔ hex so normalization is exercised end-to-end.
const HEX = 'a'.repeat(64);
const NPUB = 'npub1valid';

jest.mock('nostr-tools/nip19', () => ({
  decode: (value: string) => {
    if (value === NPUB || value === NPUB.toLowerCase()) {
      return { type: 'npub', data: 'a'.repeat(64) };
    }
    throw new Error('invalid bech32');
  },
}));

const ADDRESS = 'ak_holder1';
const ADDRESS2 = 'ak_holder2';
const PROVIDER = 'nostr';

describe('IdentityService (Task 05)', () => {
  let service: IdentityService;
  let accountRepo: {
    findOne: jest.Mock;
    find: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let membershipRepo: {
    query: jest.Mock;
    metadata: { schema?: string; tableName: string };
  };
  let retiredRepo: { metadata: { schema?: string; tableName: string } };
  let eventEmitter: { emit: jest.Mock };
  let qb: {
    select: jest.Mock;
    where: jest.Mock;
    getMany: jest.Mock;
  };

  beforeEach(async () => {
    qb = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
    };
    accountRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    };
    membershipRepo = {
      query: jest.fn().mockResolvedValue([]),
      metadata: { tableName: 'room_membership' },
    };
    retiredRepo = { metadata: { tableName: 'room_retired_pubkey' } };
    eventEmitter = { emit: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        IdentityService,
        { provide: getRepositoryToken(Account), useValue: accountRepo },
        {
          provide: getRepositoryToken(RoomMembership),
          useValue: membershipRepo,
        },
        {
          provide: getRepositoryToken(RoomRetiredPubkey),
          useValue: retiredRepo,
        },
        {
          provide: tgrConfig.KEY,
          useValue: { nostrLinkProvider: PROVIDER },
        },
        { provide: EventEmitter2, useValue: eventEmitter },
      ],
    }).compile();

    service = moduleRef.get(IdentityService);
  });

  /** Asserts the single `setMemberPubkey` statement wrote `pubkey` for `address`. */
  function expectPubkeyWrite(address: string, pubkey: string | null): void {
    expect(membershipRepo.query).toHaveBeenCalledTimes(1);
    const [sql, params] = membershipRepo.query.mock.calls[0];
    expect(sql).toContain('WHERE member_address = $1');
    expect(params).toEqual([address, pubkey]);
  }

  describe('getPubkeyForAddress', () => {
    it('returns hex for a holder linked with a hex pubkey', async () => {
      accountRepo.findOne.mockResolvedValue({
        address: ADDRESS,
        links: { [PROVIDER]: HEX },
      });
      expect(await service.getPubkeyForAddress(ADDRESS)).toBe(HEX);
    });

    it('returns hex for a holder linked with an npub', async () => {
      accountRepo.findOne.mockResolvedValue({
        address: ADDRESS,
        links: { [PROVIDER]: NPUB },
      });
      expect(await service.getPubkeyForAddress(ADDRESS)).toBe(HEX);
    });

    it('returns null for an unlinked holder', async () => {
      accountRepo.findOne.mockResolvedValue({ address: ADDRESS, links: {} });
      expect(await service.getPubkeyForAddress(ADDRESS)).toBeNull();
    });

    it('returns null for a malformed nostr link', async () => {
      accountRepo.findOne.mockResolvedValue({
        address: ADDRESS,
        links: { [PROVIDER]: 'not-a-pubkey' },
      });
      expect(await service.getPubkeyForAddress(ADDRESS)).toBeNull();
    });

    it('serves a second lookup from cache (no second DB read)', async () => {
      accountRepo.findOne.mockResolvedValue({
        address: ADDRESS,
        links: { [PROVIDER]: HEX },
      });
      await service.getPubkeyForAddress(ADDRESS);
      await service.getPubkeyForAddress(ADDRESS);
      expect(accountRepo.findOne).toHaveBeenCalledTimes(1);
    });
  });

  describe('getAddressForPubkey', () => {
    it('resolves a hex input to the linked address', async () => {
      qb.getMany.mockResolvedValue([
        { address: ADDRESS, links: { [PROVIDER]: HEX } },
      ]);
      expect(await service.getAddressForPubkey(HEX)).toBe(ADDRESS);
    });

    it('resolves an npub input to the same address as its hex', async () => {
      qb.getMany.mockResolvedValue([
        { address: ADDRESS, links: { [PROVIDER]: HEX } },
      ]);
      expect(await service.getAddressForPubkey(NPUB)).toBe(ADDRESS);
    });

    it('matches a candidate stored as npub against a hex query', async () => {
      qb.getMany.mockResolvedValue([
        { address: ADDRESS2, links: { [PROVIDER]: NPUB } },
      ]);
      expect(await service.getAddressForPubkey(HEX)).toBe(ADDRESS2);
    });

    it('returns null for an unknown pubkey', async () => {
      qb.getMany.mockResolvedValue([]);
      expect(await service.getAddressForPubkey(HEX)).toBeNull();
    });

    it('returns null for an unparseable pubkey input', async () => {
      expect(await service.getAddressForPubkey('garbage')).toBeNull();
      expect(accountRepo.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('onLinkChanged (link handler)', () => {
    it('sets member_pubkey and does NOT re-emit (avoids handler loop)', async () => {
      accountRepo.findOne.mockResolvedValue({
        address: ADDRESS,
        links: { [PROVIDER]: HEX },
      });
      await service.onLinkChanged({ address: ADDRESS });

      expectPubkeyWrite(ADDRESS, HEX);
      // The originating event already reached Task 06; re-emitting would loop.
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('nulls member_pubkey on unlink (links no longer has the provider)', async () => {
      accountRepo.findOne.mockResolvedValue({ address: ADDRESS, links: {} });
      await service.onLinkChanged({ address: ADDRESS });

      expectPubkeyWrite(ADDRESS, null);
    });

    it('ignores an empty payload', async () => {
      await service.onLinkChanged({ address: '' });
      expect(membershipRepo.query).not.toHaveBeenCalled();
    });
  });

  describe('reresolveAddress (direct caller)', () => {
    it('emits tgr.link.changed when called directly (default emit=true)', async () => {
      accountRepo.findOne.mockResolvedValue({
        address: ADDRESS,
        links: { [PROVIDER]: HEX },
      });
      await service.reresolveAddress(ADDRESS);

      expectPubkeyWrite(ADDRESS, HEX);
      expect(eventEmitter.emit).toHaveBeenCalledWith(TGR_LINK_CHANGED, {
        address: ADDRESS,
      });
    });

    it('nulls member_pubkey + emits on a direct unlink correction', async () => {
      accountRepo.findOne.mockResolvedValue({ address: ADDRESS, links: {} });
      await service.reresolveAddress(ADDRESS);

      expectPubkeyWrite(ADDRESS, null);
      expect(eventEmitter.emit).toHaveBeenCalledWith(TGR_LINK_CHANGED, {
        address: ADDRESS,
      });
    });
  });

  describe('unlinked-but-eligible invariant (§6.6)', () => {
    it('never writes a malformed pubkey — nulls member_pubkey instead', async () => {
      accountRepo.findOne.mockResolvedValue({
        address: ADDRESS,
        links: { [PROVIDER]: 'deadbeef' }, // wrong length → unparseable
      });
      await service.reresolveAddress(ADDRESS, { emit: false });

      // member_pubkey set to null (not the malformed value), eligibility/
      // relay_state untouched (this service writes neither).
      expectPubkeyWrite(ADDRESS, null);
      const [sql] = membershipRepo.query.mock.calls[0];
      expect(sql).not.toMatch(/eligible = \$/);
      expect(sql).not.toMatch(/relay_state = \$/);
    });
  });

  describe('cache maintenance', () => {
    it('re-link to a new pubkey drops the stale reverse entry', () => {
      const HEX2 = 'b'.repeat(64);
      service.setCacheEntry(ADDRESS, HEX);
      service.setCacheEntry(ADDRESS, HEX2);
      // Reverse lookup for the old hex must no longer resolve via cache.
      expect((service as any).pubkeyToAddress.get(HEX)).toBeUndefined();
      expect((service as any).pubkeyToAddress.get(HEX2)).toBe(ADDRESS);
    });

    it('clearCacheEntry removes both directions', () => {
      service.setCacheEntry(ADDRESS, HEX);
      service.clearCacheEntry(ADDRESS);
      expect(service.cacheSize).toBe(0);
      expect((service as any).pubkeyToAddress.get(HEX)).toBeUndefined();
    });
  });

  // The SQL itself runs against Postgres in identity.service.integration.spec.ts.
  describe('setMemberPubkey', () => {
    const OLD = 'c'.repeat(64);

    it('returns the retired keys and emits tgr.pubkey.retired for each', async () => {
      membershipRepo.query.mockResolvedValue([
        {
          sale_address: 'ct_a',
          member_address: ADDRESS,
          pubkey: OLD,
          relay_state: 'added',
        },
        {
          sale_address: 'ct_b',
          member_address: ADDRESS,
          pubkey: OLD,
          relay_state: 'pending_add',
        },
      ]);

      const retired = await service.setMemberPubkey(
        { member_address: ADDRESS },
        HEX,
      );

      expect(retired).toEqual([
        {
          saleAddress: 'ct_a',
          memberAddress: ADDRESS,
          pubkey: OLD,
          relayState: 'added',
        },
        {
          saleAddress: 'ct_b',
          memberAddress: ADDRESS,
          pubkey: OLD,
          relayState: 'pending_add',
        },
      ]);
      expect(eventEmitter.emit.mock.calls).toEqual([
        [
          TGR_PUBKEY_RETIRED,
          { saleAddress: 'ct_a', memberAddress: ADDRESS, pubkey: OLD },
        ],
        [
          TGR_PUBKEY_RETIRED,
          { saleAddress: 'ct_b', memberAddress: ADDRESS, pubkey: OLD },
        ],
      ]);
    });

    it('records but does not emit for a row whose key was already removed', async () => {
      membershipRepo.query.mockResolvedValue([
        {
          sale_address: 'ct_a',
          member_address: ADDRESS,
          pubkey: OLD,
          relay_state: 'removed',
        },
      ]);

      const retired = await service.setMemberPubkey(
        { member_address: ADDRESS },
        null,
      );

      expect(retired).toHaveLength(1);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('writes the other row columns in the same statement, by id', async () => {
      await service.setMemberPubkey({ id: 7 }, HEX, {
        eligible: true,
        role: 'admin',
        relay_state: 'pending_add',
      });

      const [sql, params] = membershipRepo.query.mock.calls[0];
      expect(sql).toContain('WHERE id = $1');
      expect(sql).toContain('eligible = $3, role = $4, relay_state = $5');
      expect(params).toEqual([7, HEX, true, 'admin', 'pending_add']);
    });

    it('qualifies both tables with the repository schema', async () => {
      membershipRepo.metadata = { schema: 'tgr', tableName: 'room_membership' };
      retiredRepo.metadata = {
        schema: 'tgr',
        tableName: 'room_retired_pubkey',
      };

      await service.setMemberPubkey({ member_address: ADDRESS }, HEX);

      const [sql] = membershipRepo.query.mock.calls[0];
      expect(sql).toContain('FROM "tgr"."room_membership"');
      expect(sql).toContain('INSERT INTO "tgr"."room_retired_pubkey"');
    });
  });
});
