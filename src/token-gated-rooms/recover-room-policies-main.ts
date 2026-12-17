import 'reflect-metadata';
import { readFile } from 'node:fs/promises';
import { Logger, Module } from '@nestjs/common';
import { ConfigModule, ConfigType } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { getRepositoryToken, TypeOrmModule } from '@nestjs/typeorm';
import { AeSdkService } from '@/ae/ae-sdk.service';
import { DATABASE_CONFIG } from '@/configs/database';
import { NETWORKS } from '@/configs/network';
import { Token } from '@/tokens/entities/token.entity';
import tgrConfig from './config/tgr.config';
import { CommunityRoom } from './entities/community-room.entity';
import { RoomEligibilityModule } from './room-eligibility.module';
import { recoverConfirmedRoomPolicies } from './services/community-room-backfill.service';
import { RoomStateService } from './services/room-state.service';

@Module({
  imports: [
    ConfigModule.forFeature(tgrConfig),
    EventEmitterModule.forRoot(),
    TypeOrmModule.forRoot({ ...DATABASE_CONFIG, synchronize: false }),
    TypeOrmModule.forFeature([Token, CommunityRoom]),
    RoomEligibilityModule,
  ],
  providers: [AeSdkService, RoomStateService],
})
class RoomPolicyRecoveryModule {}

const logger = new Logger('RoomPolicyRecovery');

async function main(): Promise<void> {
  if (!Object.hasOwn(NETWORKS, process.env.AE_NETWORK_ID ?? '')) {
    throw new Error('Set AE_NETWORK_ID to ae_mainnet or ae_uat');
  }
  const [flag, path, ...extra] = process.argv.slice(2);
  if (flag && (flag !== '--prior-confirmations' || !path || extra.length)) {
    throw new Error(
      'Usage: recover-room-policies-main.js [--prior-confirmations FILE]',
    );
  }
  const manifest: unknown = path
    ? JSON.parse(await readFile(path, 'utf8'))
    : [];
  if (
    !Array.isArray(manifest) ||
    manifest.some(
      (row) =>
        row?.previously_confirmed !== true ||
        typeof row.sale_address !== 'string' ||
        !row.sale_address,
    )
  ) {
    throw new Error('Invalid prior confirmations manifest');
  }
  const priorSaleAddresses = [
    ...new Set<string>(manifest.map((row) => row.sale_address)),
  ];
  if (priorSaleAddresses.length !== manifest.length) {
    throw new Error('Duplicate sale address in prior confirmations manifest');
  }
  const app = await NestFactory.createApplicationContext(
    RoomPolicyRecoveryModule,
    {
      abortOnError: false,
    },
  );
  try {
    const tokens = app.get(getRepositoryToken(Token));
    const roomState = app.get(RoomStateService);
    const { backfillBatchSize } = app.get<ConfigType<typeof tgrConfig>>(
      tgrConfig.KEY,
    );
    let cursor = '';
    let processed = 0;
    let failed = 0;
    do {
      const batch = await recoverConfirmedRoomPolicies(
        tokens,
        roomState,
        backfillBatchSize,
        cursor,
        logger,
      );
      cursor = batch.nextCursor;
      processed += batch.processed;
      failed += batch.failed;
    } while (cursor);
    for (
      let offset = 0;
      offset < priorSaleAddresses.length;
      offset += backfillBatchSize
    ) {
      const batch = await recoverConfirmedRoomPolicies(
        tokens,
        roomState,
        backfillBatchSize,
        '',
        logger,
        priorSaleAddresses.slice(offset, offset + backfillBatchSize),
      );
      processed += batch.processed;
      failed += batch.failed;
    }
    logger.log(`Recovered ${processed} room policies, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } finally {
    await app.close();
  }
}

void main().catch((error) => {
  logger.error('Room policy recovery failed', error);
  process.exitCode = 1;
});
