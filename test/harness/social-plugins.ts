import { encode, Encoding } from '@aeternity/aepp-sdk';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { Account } from '@/account/entities/account.entity';
import { AccountService } from '@/account/services/account.service';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { SocialTippingTransactionProcessorService } from '@/plugins/social-tipping/services/social-tipping-transaction-processor.service';
import { SocialTippingPluginSyncService } from '@/plugins/social-tipping/social-tipping-plugin-sync.service';
import { PostPersistenceService } from '@/plugins/social/services/post-persistence.service';
import { PostTransactionProcessorService } from '@/plugins/social/services/post-transaction-processor.service';
import { PostTransactionValidationService } from '@/plugins/social/services/post-transaction-validation.service';
import { PostTypeDetectionService } from '@/plugins/social/services/post-type-detection.service';
import { TopicManagementService } from '@/plugins/social/services/topic-management.service';
import { SocialPluginSyncService } from '@/plugins/social/social-plugin-sync.service';
import { POST_CONTRACTS } from '@/social/config/post-contracts.config';
import { Post } from '@/social/entities/post.entity';
import { Topic } from '@/social/entities/topic.entity';
import { Tip } from '@/tipping/entities/tip.entity';
import { Token } from '@/tokens/entities/token.entity';
import { Transaction } from '@/transactions/entities/transaction.entity';

/** What `createSocialPlugins` needs in its database. */
export const SOCIAL_ENTITIES = [
  Account,
  Post,
  Tip,
  Token,
  Topic,
  Transaction,
  Tx,
];

export const POSTED_AT = 1_797_926_667_484;

/** A valid, distinct account address per number. */
export const accountAddress = (id: number) =>
  encode(Buffer.alloc(32, id), Encoding.AccountAddress);

/** The call that creates post `<id>_v3`. `media` is the contract's list argument. */
export const postTx = (
  id: number,
  author: string,
  content: string,
  media: string[] = [],
) =>
  ({
    hash: `th_post${id}`,
    type: 'ContractCallTx',
    function: 'post_without_tip',
    caller_id: author,
    contract_id: POST_CONTRACTS[0].contractAddress,
    block_height: 1_399_905,
    micro_time: String(POSTED_AT + id),
    raw: {
      arguments: [
        { type: 'string', value: content },
        {
          type: 'list',
          value: media.map((value) => ({ type: 'string', value })),
        },
      ],
      return: { type: 'int', value: id },
    },
  }) as unknown as Tx;

/** A spend whose payload says what it tips, e.g. `TIP_POST:1_v3`. */
export const tipTx = (
  hash: string,
  from: string,
  to: string,
  payload: string,
  amount: string | number = '1000000000000000000',
) =>
  ({
    hash,
    type: 'SpendTx',
    sender_id: from,
    recipient_id: to,
    block_height: 1_399_906,
    micro_time: String(POSTED_AT),
    raw: { payload: encode(Buffer.from(payload), Encoding.Bytearray), amount },
  }) as unknown as Tx;

/** The social and tipping plugins, real down to the database. */
export function createSocialPlugins(dataSource: DataSource) {
  const posts = dataSource.getRepository(Post);
  const topics = dataSource.getRepository(Topic);
  const events = new EventEmitter2();
  const queueTrending = jest.fn().mockResolvedValue(undefined);
  const tokensService = { queueTrendingScoresForSymbols: queueTrending } as any;
  const accountService = new AccountService(
    dataSource.getRepository(Account),
    dataSource.getRepository(Transaction),
  );
  const shortsTips = { accepts: jest.fn().mockResolvedValue(true) };

  return {
    events,
    queueTrending,
    shortsTips,
    social: new SocialPluginSyncService(
      {} as any,
      new PostTransactionProcessorService(
        posts,
        new PostTransactionValidationService(
          posts,
          new ConfigService({ social: { contracts: POST_CONTRACTS } }),
        ),
        new PostTypeDetectionService(),
        new TopicManagementService(topics, posts),
        new PostPersistenceService(posts, topics, events),
        tokensService,
      ),
    ),
    tipping: new SocialTippingPluginSyncService(
      {} as any,
      new SocialTippingTransactionProcessorService(
        dataSource.getRepository(Tip),
        accountService,
        posts,
        tokensService,
        events,
        shortsTips as any,
      ),
    ),
  };
}
