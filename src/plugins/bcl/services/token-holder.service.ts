import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager } from 'typeorm';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { Token } from '@/tokens/entities/token.entity';
import { TokenHolder } from '@/tokens/entities/token-holders.entity';
import { TokensService } from '@/tokens/tokens.service';
import { BCL_FUNCTIONS } from '@/configs';
import { BalanceIndexerService } from '@/token-gated-rooms/services/balance-indexer.service';
import { Encoded } from '@aeternity/aepp-sdk';
import BigNumber from 'bignumber.js';

@Injectable()
export class TokenHolderService {
  private readonly logger = new Logger(TokenHolderService.name);

  constructor(
    @InjectRepository(TokenHolder)
    private tokenHolderRepository: Repository<TokenHolder>,
    private readonly tokenService: TokensService,
    private readonly balanceIndexer: BalanceIndexerService,
  ) {}

  /**
   * Determine if transaction increases token balance (buy or create_community with volume)
   */
  private isBuyTransaction(tx: Tx, volume: BigNumber): boolean {
    return (
      tx.function === BCL_FUNCTIONS.buy ||
      (tx.function === BCL_FUNCTIONS.create_community && volume.gt(0))
    );
  }

  /**
   * Calculate new balance based on transaction type
   */
  private calculateNewBalance(
    currentBalance: BigNumber,
    volume: BigNumber,
    isBuy: boolean,
  ): BigNumber {
    const normalizedBalance = currentBalance.isNegative()
      ? new BigNumber(0)
      : currentBalance;
    const nextBalance = isBuy
      ? normalizedBalance.plus(volume)
      : normalizedBalance.minus(volume);
    return nextBalance.isNegative() ? new BigNumber(0) : nextBalance;
  }

  private async getPositiveHolderCount(
    aex9Address: string,
    repository: Repository<TokenHolder>,
  ): Promise<number> {
    return repository
      .createQueryBuilder('token_holders')
      .where('token_holders.aex9_address = :aex9_address', {
        aex9_address: aex9Address,
      })
      .andWhere('token_holders.balance > 0')
      .getCount();
  }

  /** A caller supplying a transaction invokes the callback after commit. */
  async updateTokenHolder(
    token: Token,
    tx: Tx,
    volume: BigNumber,
    manager?: EntityManager,
  ): Promise<(() => void) | null> {
    if (
      !token.address ||
      (tx.function === BCL_FUNCTIONS.create_community && volume.isZero())
    ) {
      return null;
    }

    const applyTrade = (manager: EntityManager) =>
      this.applyTrade(token, tx, volume, manager);
    if (manager) {
      return applyTrade(manager);
    }

    const emit =
      await this.tokenHolderRepository.manager.transaction(applyTrade);
    emit?.();
    try {
      await this.tokenService.loadAndSaveTokenHoldersFromMdw(
        token.sale_address as Encoded.ContractAddress,
      );
    } catch (error) {
      this.logger.error(
        'Error loading and saving token holders from mdw',
        error,
      );
    }
    return null;
  }

  private async applyTrade(
    token: Token,
    tx: Tx,
    volume: BigNumber,
    manager: EntityManager,
  ): Promise<(() => void) | null> {
    const isBuy = this.isBuyTransaction(tx, volume);
    try {
      const bigNumberVolume = new BigNumber(volume).multipliedBy(10 ** 18);
      const repository = manager.getRepository(TokenHolder);
      const tokenRepository = manager.getRepository(Token);

      // Take the token lock before touching holders, as the snapshot writer does.
      await tokenRepository.increment(
        { sale_address: token.sale_address },
        'holder_trade_version',
        1,
      );

      const findHolder = () =>
        repository.findOne({
          where: {
            aex9_address: token.address,
            address: tx.caller_id,
          },
          lock: { mode: 'pessimistic_write' },
        });

      let tokenHolder = await findHolder();
      let countChanged = false;
      if (!tokenHolder && isBuy) {
        // The account balance sync can insert a row before this trade does.
        const inserted = await repository.query(
          `INSERT INTO "token_holder" ("id", "aex9_address", "address", "balance", "last_tx_hash", "block_number")
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT ("id") DO NOTHING
           RETURNING "id"`,
          [
            `${tx.caller_id}_${token.address}`,
            token.address,
            tx.caller_id,
            bigNumberVolume.toFixed(),
            tx.hash,
            tx.block_height,
          ],
        );
        countChanged = inserted.length > 0;
        if (!countChanged) {
          tokenHolder = await findHolder();
          if (!tokenHolder) {
            throw new Error(
              `Token holder ${tx.caller_id}_${token.address} conflicted on insert but could not be read`,
            );
          }
        }
      }

      if (tokenHolder) {
        const wasHolder = tokenHolder.balance.gt(0);
        const newBalance = this.calculateNewBalance(
          tokenHolder.balance,
          bigNumberVolume,
          isBuy,
        );
        const isHolder = newBalance.gt(0);

        await repository.update(tokenHolder.id, {
          balance: newBalance,
          last_tx_hash: tx.hash,
          block_number: tx.block_height,
        });

        countChanged =
          wasHolder !== isHolder || (isHolder && token.holders_count === 0);
      }
      if (countChanged) {
        const count = await this.getPositiveHolderCount(
          token.address,
          repository,
        );
        await tokenRepository.update(token.sale_address, {
          holders_count: count,
        });
      }

      // Eligibility uses a separate ledger and holder sync may have already pruned the seller.
      const tokenAddress = token.address;
      const holderAddress = tx.caller_id;
      const delta = isBuy ? bigNumberVolume : bigNumberVolume.negated();
      const changed = await this.balanceIndexer.applyDelta(
        tokenAddress,
        holderAddress,
        delta,
        tx.block_height ?? 0,
        manager,
      );
      return changed === null
        ? null
        : () =>
            this.balanceIndexer.emitBalanceChanged(tokenAddress, holderAddress);
    } catch (error) {
      this.logger.error('Error updating token holder', error);
      throw error;
    }
  }
}
