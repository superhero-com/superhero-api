import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { KeyBlock } from '@/mdw-sync/entities/key-block.entity';
import { PluginFailedTransaction } from '@/mdw-sync/entities/plugin-failed-transaction.entity';
import { PluginSyncState } from '@/mdw-sync/entities/plugin-sync-state.entity';
import { SyncState } from '@/mdw-sync/entities/sync-state.entity';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { BlockSyncService } from '@/mdw-sync/services/block-sync.service';
import { PluginBatchProcessorService } from '@/mdw-sync/services/plugin-batch-processor.service';
import { PluginFailedTransactionService } from '@/mdw-sync/services/plugin-failed-transaction.service';
import { PluginRegistryService } from '@/mdw-sync/services/plugin-registry.service';
import { Plugin } from '@/plugins/plugin.interface';

/** What `bootIndexer` needs in its database. */
export const INDEXER_ENTITIES = [
  KeyBlock,
  PluginFailedTransaction,
  PluginSyncState,
  SyncState,
  Tx,
];

/** The indexer from the middleware to the plugins, as a started container has it. */
export async function bootIndexer(
  dataSource: DataSource,
  config: ConfigService,
  plugins: Plugin[],
) {
  const states = dataSource.getRepository(PluginSyncState);
  const txs = dataSource.getRepository(Tx);
  const registry = new PluginRegistryService(plugins, states);
  await registry.initializePluginSyncStates();
  const batches = new PluginBatchProcessorService(
    registry,
    new PluginFailedTransactionService(
      dataSource.getRepository(PluginFailedTransaction),
      txs,
      dataSource.getRepository(SyncState),
      dataSource,
      registry,
      config,
    ),
    states,
  );
  const blocks = new BlockSyncService(
    txs,
    dataSource.getRepository(KeyBlock),
    config,
    batches,
  );

  return {
    /** Reads a height range, oldest first as live sync or newest first as backfill. */
    sync: (from: number, to: number, order: 'forward' | 'backward') =>
      blocks.syncBlockRange(from, to, order === 'backward'),
    /** The pass every boot runs over the stored transactions. */
    refreshStored: () => registry.autoUpdatePluginData(),
  };
}
