import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Account } from '@/account/entities/account.entity';
import tgrConfig from './config/tgr.config';
import { CommunityRoom } from './entities/community-room.entity';
import { RoomMembership } from './entities/room-membership.entity';
import { RoomRetiredPubkey } from './entities/room-retired-pubkey.entity';
import { TokenBalance } from './entities/token-balance.entity';
import { EligibilityService } from './services/eligibility.service';
import { IdentityService } from './services/identity.service';

@Module({
  imports: [
    ConfigModule.forFeature(tgrConfig),
    TypeOrmModule.forFeature([
      Account,
      CommunityRoom,
      RoomMembership,
      RoomRetiredPubkey,
      TokenBalance,
    ]),
  ],
  providers: [EligibilityService, IdentityService],
  exports: [EligibilityService, IdentityService],
})
export class RoomEligibilityModule {}
