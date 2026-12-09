import {
  fetchJson,
  resolveMiddlewareNextUrl,
  resolveMiddlewareNextUrlSafely,
} from '@/utils/common';
import {
  isDatabaseConnectionOrPoolError,
  logDatabaseIssue,
  runWithDatabaseIssueLogging,
} from '@/utils/database-issue-logging';
import { ITransaction } from '@/utils/types';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import camelcaseKeysDeep from 'camelcase-keys-deep';
import { In, Repository } from 'typeorm';
import { KeyBlock } from '../entities/key-block.entity';
import { Tx } from '../entities/tx.entity';
import { PluginBatchProcessorService } from './plugin-batch-processor.service';
import { SyncDirectionEnum } from '../types/sync-direction';
import { isSelfTransferTx } from '../utils/common';
import { toMdwTx } from '../utils/to-mdw-tx';

@Injectable()
export class BlockSyncService {
  private readonly logger = new Logger(BlockSyncService.name);

  constructor(
    @InjectRepository(Tx)
    private txRepository: Repository<Tx>,
    @InjectRepository(KeyBlock)
    private blockRepository: Repository<KeyBlock>,
    private configService: ConfigService,
    private pluginBatchProcessor: PluginBatchProcessorService,
  ) {}

  async syncBlocks(startHeight: number, endHeight: number): Promise<void> {
    const middlewareUrl = this.configService.get<string>('mdw.middlewareUrl');

    // Use batch endpoint to fetch multiple blocks at once
    const limit = Math.min(endHeight - startHeight + 1, 100);
    const scope = `gen:${startHeight}-${endHeight}`;
    let url = `${middlewareUrl}/v3/key-blocks?scope=${scope}&limit=${limit}`;
    const blocksToSave: Partial<KeyBlock>[] = [];

    // Process all pages
    while (url) {
      const response = await fetchJson(url);
      const blocks = response?.data || [];

      // Convert blocks to entity format
      for (const block of blocks) {
        blocksToSave.push(this.normalizeKeyBlock(block));
      }

      // Check if there's a next page
      url = resolveMiddlewareNextUrlSafely(
        response.next,
        middlewareUrl,
        this.logger,
        'BlockSyncService.syncBlocks',
      );
    }

    // Batch upsert all blocks (split into smaller batches to avoid PostgreSQL parameter limits)
    // Using upsert to handle duplicate key violations gracefully during parallel processing
    // Using 'height' as conflict path since it has a unique constraint and each height should map to one block
    if (blocksToSave.length > 0) {
      const saveBatchSize = 1000; // Safe batch size for PostgreSQL
      for (let i = 0; i < blocksToSave.length; i += saveBatchSize) {
        const batch = blocksToSave.slice(i, i + saveBatchSize);
        await runWithDatabaseIssueLogging({
          logger: this.logger,
          stage: 'key-block upsert',
          context: {
            startHeight,
            endHeight,
            batchStart: i,
            batchSize: batch.length,
          },
          operation: () =>
            this.blockRepository.upsert(batch, {
              conflictPaths: ['height'],
              skipUpdateIfNoValuesChanged: true,
            }),
        });
      }
      this.logger.debug(
        `Synced ${blocksToSave.length} blocks (${startHeight}-${endHeight})`,
      );
    }
  }

  async syncTransactions(
    startHeight: number,
    endHeight: number,
    useBulkMode = false,
    backward = false,
    collectHashes = true,
    dispatchToPlugins = true,
  ): Promise<Map<number, string[]>> {
    const pageLimit = Math.min(
      this.configService.get<number>('mdw.pageLimit', 100),
      100,
    );

    const middlewareUrl = this.configService.get<string>('mdw.middlewareUrl');

    const queryParams = new URLSearchParams({
      direction: backward ? 'backward' : 'forward',
      limit: pageLimit.toString(),
      scope: `gen:${startHeight}-${endHeight}`,
    });

    const url = `${middlewareUrl}/v3/transactions?${queryParams}`;
    const txHashesByBlock = collectHashes ? new Map<number, string[]>() : null;
    return this.processTransactionPage(
      url,
      useBulkMode,
      txHashesByBlock,
      dispatchToPlugins,
    );
  }

  private async processTransactionPage(
    url: string,
    useBulkMode = false,
    txHashesByBlock: Map<number, string[]> | null = new Map(),
    dispatchToPlugins = true,
  ): Promise<Map<number, string[]>> {
    let nextUrl: string | null = url;
    const middlewareUrl = this.configService.get<string>('mdw.middlewareUrl');
    // Block validation reads every height missing from txHashesByBlock as
    // emptied and deletes its stored txs, so a page it cannot read or follow
    // must abort the sweep instead of ending it early.
    const mustReadEveryPage = txHashesByBlock !== null;

    while (nextUrl) {
      const response = await fetchJson(nextUrl);
      if (mustReadEveryPage && !Array.isArray(response?.data)) {
        throw new Error(
          `Middleware returned no transaction page for ${nextUrl}`,
        );
      }
      const transactions = response?.data || [];

      if (transactions.length === 0) {
        break;
      }

      const mdwTxs: Partial<Tx>[] = [];
      for (const tx of transactions) {
        const camelTx = camelcaseKeysDeep(tx) as ITransaction;
        if (isSelfTransferTx(camelTx)) {
          continue;
        }
        mdwTxs.push(toMdwTx(camelTx));
      }

      // Track every transaction MDW reports for this block (minus self-
      // transfers, which the indexer always drops). Block validation uses
      // this "observed" set to detect reorgs: anything in the DB that is
      // NOT in this set is considered reorged away.
      //
      // IMPORTANT: this must be populated BEFORE the plugin relevance filter.
      // Otherwise a misconfigured plugin (e.g. `filters()` returns []) would
      // shrink the observed set to empty and BlockValidationService would
      // delete canonical, still-on-chain transactions from `txs`.
      if (txHashesByBlock) {
        for (const tx of mdwTxs) {
          if (tx.hash && tx.block_height !== undefined) {
            const blockHeight = tx.block_height;
            if (!txHashesByBlock.has(blockHeight)) {
              txHashesByBlock.set(blockHeight, []);
            }
            txHashesByBlock.get(blockHeight)!.push(tx.hash);
          }
        }
      }

      // Drop transactions that do not match any registered plugin filter.
      // The indexer must only persist transactions the application actually
      // cares about; everything else is noise and wastes storage.
      const relevantTxs =
        this.pluginBatchProcessor.filterRelevantTransactions(mdwTxs);

      if (relevantTxs.length > 0) {
        if (useBulkMode) {
          try {
            await this.bulkInsertTransactions(relevantTxs, dispatchToPlugins);
          } catch (error: any) {
            if (isDatabaseConnectionOrPoolError(error)) {
              logDatabaseIssue({
                logger: this.logger,
                stage: 'transaction bulk upsert',
                error,
                context: {
                  url: nextUrl,
                  transactionCount: relevantTxs.length,
                  useBulkMode,
                },
              });
              throw error;
            }

            this.logger.error(
              `Bulk insert failed for page, trying repository.save as fallback`,
              error,
            );
            const saved = await this.txRepository.save(relevantTxs);
            const savedArr = Array.isArray(saved) ? saved : [saved];
            if (dispatchToPlugins && savedArr.length > 0) {
              await this.pluginBatchProcessor.processBatch(
                savedArr,
                SyncDirectionEnum.Backward,
              );
            }
          }
        } else {
          const saved = await runWithDatabaseIssueLogging({
            logger: this.logger,
            stage: 'transaction save',
            context: {
              url: nextUrl,
              transactionCount: relevantTxs.length,
              useBulkMode,
            },
            operation: () => this.txRepository.save(relevantTxs),
          });
          const savedArr = Array.isArray(saved) ? saved : [saved];
          if (dispatchToPlugins && savedArr.length > 0) {
            await this.pluginBatchProcessor.processBatch(
              savedArr,
              SyncDirectionEnum.Backward,
            );
          }
        }
      }

      nextUrl = mustReadEveryPage
        ? resolveMiddlewareNextUrl(response.next, middlewareUrl)
        : resolveMiddlewareNextUrlSafely(
            response.next,
            middlewareUrl,
            this.logger,
            'BlockSyncService.processTransactionPage',
          );
    }

    return txHashesByBlock ?? new Map();
  }

  /**
   * Bulk insert transactions using repository.upsert() method.
   * Processes each batch immediately after insertion for plugins, unless
   * dispatchToPlugins is off.
   * Returns the successfully upserted partials (no DB re-read) so callers
   * can extract hash/block_height without doubling heap usage.
   */
  private async bulkInsertTransactions(
    txs: Partial<Tx>[],
    dispatchToPlugins = true,
  ): Promise<Partial<Tx>[]> {
    if (txs.length === 0) {
      return [];
    }

    const batchSize = 500;
    const accepted: Partial<Tx>[] = [];

    for (let i = 0; i < txs.length; i += batchSize) {
      const batch = txs.slice(i, i + batchSize);

      try {
        // Skipped rows are missing from RETURNING and TypeORM merges it back by
        // position, so it gets copies: plugins read created_at from `batch`.
        await this.txRepository.upsert(
          batch.map((tx) => ({ ...tx })),
          {
            conflictPaths: ['hash'],
            skipUpdateIfNoValuesChanged: true,
          },
        );

        const batchHashes = batch
          .map((tx) => tx.hash)
          .filter(Boolean) as string[];

        if (dispatchToPlugins && batchHashes.length > 0) {
          const existing = await this.txRepository.find({
            select: { hash: true, logs: true, data: true },
            where: { hash: In(batchHashes) },
          });
          const pluginDataByHash = new Map(
            existing.map((t) => [t.hash, { logs: t.logs, data: t.data }]),
          );

          for (const tx of batch) {
            if (tx.hash) {
              const dbFields = pluginDataByHash.get(tx.hash);
              if (dbFields) {
                tx.logs = dbFields.logs;
                tx.data = dbFields.data;
              }
            }
          }

          await this.pluginBatchProcessor.processBatch(
            batch.filter((tx) => tx.hash) as Tx[],
            SyncDirectionEnum.Backward,
          );
        }

        accepted.push(...batch);
      } catch (error: any) {
        if (isDatabaseConnectionOrPoolError(error)) {
          logDatabaseIssue({
            logger: this.logger,
            stage: 'transaction bulk upsert batch',
            error,
            context: {
              batchStart: i,
              batchEnd: Math.min(i + batchSize, txs.length),
              batchSize: batch.length,
            },
          });
          throw error;
        }
        this.logger.error(
          `Failed to bulk upsert batch ${i + 1}-${Math.min(i + batchSize, txs.length)}: ${error.message}`,
          error.stack || error,
        );
        throw error;
      }
    }

    this.logger.log(
      dispatchToPlugins
        ? `Bulk upserted ${txs.length} transactions, processed ${accepted.length} for plugins`
        : `Bulk upserted ${txs.length} transactions`,
    );

    return accepted;
  }

  /**
   * Sync a single block range (key blocks and transactions)
   * Returns a Map of block heights to transaction hashes that were synced
   */
  async syncBlockRange(
    startHeight: number,
    endHeight: number,
    backward = false,
    collectHashes = !backward,
    dispatchToPlugins = true,
  ): Promise<Map<number, string[]>> {
    await this.syncBlocks(startHeight, endHeight);
    return this.syncTransactions(
      startHeight,
      endHeight,
      true,
      backward,
      collectHashes,
      dispatchToPlugins,
    );
  }

  private normalizeKeyBlock(block: any): Partial<KeyBlock> {
    return {
      ...block,
      nonce: block?.nonce?.toString() || '0',
      pow: Array.isArray(block?.pow) ? block.pow : [],
      created_at: new Date(block.time),
    };
  }
}
