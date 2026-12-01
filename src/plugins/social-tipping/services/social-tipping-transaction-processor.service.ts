import { AccountService } from '@/account/services/account.service';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager } from 'typeorm';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { SyncDirection } from '../../plugin.interface';
import { decode, toAe } from '@aeternity/aepp-sdk';
import { Tip } from '@/tipping/entities/tip.entity';
import { Post } from '@/social/entities/post.entity';
import { TokensService } from '@/tokens/tokens.service';
import { refreshTrendingScoresForPostSafely } from '@/social/utils/token-mentions.util';
import { isSelfTip } from '@/tipping/utils/is-self-tip.util';
import { SyncDirectionEnum } from '@/mdw-sync/types/sync-direction';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { TIP_RECEIVED_EVENT, TipReceivedEventPayload } from '../events';
import type { ShortsTipsService } from '@/shorts/shorts-tips.service';
import { parseShortTip } from '@/tipping/utils/short-tip.util';

@Injectable()
export class SocialTippingTransactionProcessorService {
  private readonly logger = new Logger(
    SocialTippingTransactionProcessorService.name,
  );

  constructor(
    @InjectRepository(Tip)
    private readonly tipRepository: Repository<Tip>,
    private readonly accountService: AccountService,
    @InjectRepository(Post)
    private readonly postRepository: Repository<Post>,
    private readonly tokensService: TokensService,
    private readonly eventEmitter: EventEmitter2,
    @Optional()
    @Inject('SHORTS_TIPS')
    private readonly shortsTips?: ShortsTipsService,
  ) {}

  /**
   * Process a tip transaction
   * @param tx - Transaction entity from MDW sync
   * @param syncDirection - Sync direction (backward/live/reorg)
   * @returns Tip if processed successfully, null otherwise
   */
  async processTransaction(
    tx: Tx,
    syncDirection: SyncDirection,
  ): Promise<Tip | null> {
    // Validate transaction
    const tipType = this.validateTransaction(tx);
    if (!tipType) {
      return null;
    }
    const short = parseShortTip(tipType);
    if (
      short &&
      (!this.shortsTips ||
        tx.block_height <= 0 ||
        !/^[1-9]\d*$/.test(String(tx.raw?.amount)) ||
        !(await this.shortsTips.accepts(tipType, tx.recipient_id)))
    )
      return null;

    // Wrap persistence in a transaction, then recalculate after commit.
    // A failure propagates so the batch processor parks the tx for retry.
    const savedTipResult = await this.tipRepository.manager.transaction(
      async (manager) => {
        return await this.saveTipFromTransaction(tx, tipType, manager);
      },
    );

    if (!savedTipResult) {
      return null;
    }

    // After commit, so a rollback can't leak a phantom push.
    this.emitTipReceivedEvent(tx, savedTipResult, syncDirection);

    await refreshTrendingScoresForPostSafely({
      post: savedTipResult.post,
      loadParentPost: (postId) =>
        this.postRepository.findOne({
          where: { id: postId },
        }),
      updateTrendingScoresForSymbols: (symbols) =>
        this.tokensService.queueTrendingScoresForSymbols(symbols),
      logError: (message, trace) => this.logger.error(message, trace),
      errorMessage:
        'Failed to refresh trending scores after processing tip transaction',
    });

    return savedTipResult.tip;
  }

  /**
   * Emits TIP_RECEIVED_EVENT for the notifications module. Live only, so a
   * backfill or reorg replay never pages anyone. Never throws into indexing.
   */
  private emitTipReceivedEvent(
    tx: Tx,
    saved: { tip: Tip; post: Post | null },
    syncDirection: SyncDirection,
  ): void {
    if (syncDirection !== SyncDirectionEnum.Live) {
      return;
    }
    if (!tx.sender_id || !tx.recipient_id || !tx.hash) {
      return;
    }
    try {
      const rawAmount = tx.raw?.amount ?? 0;
      // Link the post only when the tip paid its author; otherwise any spend
      // could name someone else's post as its target.
      const postId =
        saved.post?.sender_address === tx.recipient_id
          ? saved.post.id
          : undefined;
      const payload: TipReceivedEventPayload = {
        senderAddress: tx.sender_id,
        receiverAddress: tx.recipient_id,
        amountAe: saved.tip.amount,
        // mdw JSON can hand back a number; BigInt keeps it a plain decimal.
        amountAettos: BigInt(
          typeof rawAmount === 'number' ? Math.trunc(rawAmount) : rawAmount,
        ).toString(),
        txHash: tx.hash,
        ...(postId ? { postId } : {}),
      };
      this.eventEmitter.emit(TIP_RECEIVED_EVENT, payload);
    } catch (error) {
      this.logger.warn(
        `Failed to emit tip-received event for ${tx.hash}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Validate transaction and determine tip type
   */
  private validateTransaction(tx: Tx): false | string {
    if (!tx || tx.type !== 'SpendTx' || !tx.raw?.payload) {
      return false;
    }

    try {
      const payloadData = decode(tx.raw.payload).toString();
      if (parseShortTip(payloadData)) return payloadData;
      const supportedPayloads = ['TIP_PROFILE', 'TIP_POST'];
      if (
        !supportedPayloads.some((payload) => payloadData.startsWith(payload))
      ) {
        return false;
      }

      return payloadData as 'TIP_PROFILE' | 'TIP_POST';
    } catch (error) {
      this.logger.debug(`Failed to decode payload for transaction ${tx.hash}`);
      return false;
    }
  }

  /**
   * Save tip from transaction
   */
  private async saveTipFromTransaction(
    tx: Tx,
    tipType: string,
    manager: EntityManager,
  ): Promise<{ tip: Tip; post: Post | null } | null> {
    const tipRepository = manager.getRepository(Tip);

    const amount = tx?.raw?.amount ? toAe(tx.raw.amount) : '0';

    if (!tx.sender_id || !tx.recipient_id) {
      throw new Error(
        `Missing sender or receiver address for transaction ${tx.hash}`,
      );
    }

    // Handle post tip
    let post = null;
    if (tipType.startsWith('TIP_POST')) {
      try {
        const postId = tipType.split('TIP_POST:')[1];
        post = await manager.getRepository(Post).findOne({
          where: { id: postId },
        });
      } catch (error) {
        this.logger.error('Failed to find post', {
          postId: tipType,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (isSelfTip(tx.sender_id, tx.recipient_id, post)) {
      return null;
    }

    // Ensure sender and receiver accounts exist
    const [senderAccount, receiverAccount] = await Promise.all([
      this.accountService.ensureAccountExists(tx.sender_id, manager),
      this.accountService.ensureAccountExists(tx.recipient_id, manager),
    ]);

    if (!senderAccount || !receiverAccount) {
      throw new Error(`Failed to create accounts for transaction ${tx.hash}`);
    }

    // Use upsert to handle duplicate key violations gracefully during parallel processing
    await tipRepository.upsert(
      {
        tx_hash: tx.hash,
        sender: senderAccount,
        receiver: receiverAccount,
        amount,
        type: tipType, // Save full tip type string to match TipService behavior
        post,
        ...(parseShortTip(tipType) ? { indexed_tx: { hash: tx.hash } } : {}),
      },
      {
        conflictPaths: ['tx_hash'],
        skipUpdateIfNoValuesChanged: true,
      },
    );

    // Fetch and return the tip (either newly created or existing)
    return {
      tip: await tipRepository.findOneOrFail({
        where: { tx_hash: tx.hash },
      }),
      post,
    };
  }
}
