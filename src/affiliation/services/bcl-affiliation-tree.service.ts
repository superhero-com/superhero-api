import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Invitation } from '../entities/invitation.entity';

export type BclAffiliationTreeAddressStats = {
  address: string;
  total_invitation_count: number; // registered as inviter, open or not
  total_claimed_invitation_count: number; // redeemed as inviter
  total_revoked_invitation_count: number; // revoked as inviter
  total_pending_invitation_count: number; // still open as inviter
  total_amount_ae: number; // claimed amount as inviter
  total_received_invitation_count: number; // registered as invitee
};

export type BclAffiliationTreeInviterNode = {
  sender_address: string;
  sender: BclAffiliationTreeAddressStats;
  invitees: Array<BclAffiliationTreeAddressStats>;
  amount: number; // total amount sent to invitees (AE)
};

@Injectable()
export class BclAffiliationTreeService {
  constructor(
    @InjectRepository(Invitation)
    private readonly invitationRepo: Repository<Invitation>,
  ) {}

  async getTreeData(): Promise<{
    items: BclAffiliationTreeInviterNode[];
    meta: {
      unique_inviters: number;
      unique_invitees: number;
      total_registered: number;
      total_redeemed: number;
      total_revoked: number;
      total_amount_ae: number;
    };
  }> {
    const [inviters, claimed] = await Promise.all([
      this.invitationRepo
        .createQueryBuilder('i')
        .select('i.sender_address', 'address')
        .addSelect('COUNT(*)::int', 'registered')
        .addSelect(
          `COUNT(*) FILTER (WHERE i.status = 'claimed')::int`,
          'redeemed',
        )
        .addSelect(
          `COUNT(*) FILTER (WHERE i.status = 'revoked')::int`,
          'revoked',
        )
        .addSelect(
          `COUNT(*) FILTER (WHERE i.status = 'pending')::int`,
          'pending',
        )
        .groupBy('i.sender_address')
        .getRawMany<{
          address: string;
          registered: number;
          redeemed: number;
          revoked: number;
          pending: number;
        }>(),
      // An invitation has no invitee until it is claimed.
      this.invitationRepo
        .createQueryBuilder('i')
        .select([
          'i.sender_address AS inviter',
          'i.invitee_address AS invitee',
          'i.amount AS amount',
        ])
        .where('i.invitee_address IS NOT NULL')
        .getRawMany<{
          inviter: string;
          invitee: string;
          amount: string | null;
        }>(),
    ]);

    const countsOf = new Map(inviters.map((row) => [row.address, row]));
    const amountOf = new Map<string, number>();
    const receivedBy = new Map<string, number>();
    const inviteesOf = new Map<string, Set<string>>();
    for (const { inviter, invitee, amount } of claimed) {
      amountOf.set(
        inviter,
        (amountOf.get(inviter) ?? 0) + (Number(amount) || 0),
      );
      receivedBy.set(invitee, (receivedBy.get(invitee) ?? 0) + 1);
      inviteesOf.set(
        inviter,
        (inviteesOf.get(inviter) ?? new Set<string>()).add(invitee),
      );
    }

    // The page keeps one card per address, so an invitee who also invites
    // needs the same numbers in both places.
    const statsOf = (address: string): BclAffiliationTreeAddressStats => {
      const counts = countsOf.get(address);
      return {
        address,
        total_invitation_count: counts?.registered ?? 0,
        total_claimed_invitation_count: counts?.redeemed ?? 0,
        total_revoked_invitation_count: counts?.revoked ?? 0,
        total_pending_invitation_count: counts?.pending ?? 0,
        total_amount_ae: amountOf.get(address) ?? 0,
        total_received_invitation_count: receivedBy.get(address) ?? 0,
      };
    };
    const total = (count: 'registered' | 'redeemed' | 'revoked') =>
      inviters.reduce((sum, row) => sum + row[count], 0);

    return {
      items: inviters.map(({ address }) => ({
        sender_address: address,
        sender: statsOf(address),
        invitees: Array.from(inviteesOf.get(address) ?? [], statsOf),
        amount: amountOf.get(address) ?? 0,
      })),
      meta: {
        unique_inviters: inviters.length,
        unique_invitees: receivedBy.size,
        total_registered: total('registered'),
        total_redeemed: total('redeemed'),
        total_revoked: total('revoked'),
        total_amount_ae: Array.from(amountOf.values()).reduce(
          (sum, amount) => sum + amount,
          0,
        ),
      },
    };
  }
}
