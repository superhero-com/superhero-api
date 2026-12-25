import 'dotenv/config';
import { INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import { AeSdkService } from '@/ae/ae-sdk.service';
import { PluginSyncState } from '@/mdw-sync/entities/plugin-sync-state.entity';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { toMdwTx } from '@/mdw-sync/utils/to-mdw-tx';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import {
  MiddlewareTx,
  startFakeMiddleware,
} from '@/test/harness/fake-middleware';
import { repositories, startHttpApp } from '@/test/harness/http';
import { bootIndexer, INDEXER_ENTITIES } from '@/test/harness/indexer';
import mainnet from '@/test/harness/mainnet-governance.json';
import { ITransaction } from '@/utils/types';
import camelcaseKeysDeep from 'camelcase-keys-deep';
import { GovernanceDelegationsController } from './controllers/governance-delegations.controller';
import { GovernanceVotesController } from './controllers/governance-votes.controller';
import { GovernanceDelegation } from './entities/governance-delegation.view';
import { GovernancePollVote } from './entities/governance-poll-vote.view';
import { GovernancePoll } from './entities/governance-poll.view';
import { GovernanceRevokedDelegation } from './entities/governance-revoked-delegation.view';
import { GovernancePluginSyncService } from './governance-plugin-sync.service';
import { GovernancePlugin } from './governance.plugin';
import { GovernanceDelegationService } from './services/governance-delegation.service';
import { GovernancePollRegistry } from './services/governance-poll-registry.service';
import { GovernancePopularRankingService } from './services/governance-popular-ranking.service';
import { GovernanceVoteService } from './services/governance-vote.service';

jest.mock('@/configs/constants', () => ({
  ...jest.requireActual('@/configs/constants'),
  WAIT_TIME_WHEN_REQUEST_FAILED: 1,
}));
// The recorded transactions are mainnet ones, whatever network .env selects.
jest.mock('@/configs/network', () => {
  const actual = jest.requireActual('@/configs/network');
  return {
    ...actual,
    ACTIVE_NETWORK_ID: actual.NETWORK_ID_MAINNET,
    ACTIVE_NETWORK: actual.NETWORK_MAINNET,
  };
});

const d = process.env.DB_HOST ? describe : describe.skip;

const { endless, oldest, recent } = mainnet.polls;
const OLDEST_POLL = oldest.deployment.tx.contract_id;
const RECENT_POLL = recent.deployment.tx.contract_id;
const [firstDelegation, revocation, secondDelegation] = mainnet.delegations;
const DELEGATOR = firstDelegation.tx.caller_id;
const OTHER = 'ct_2nritSnqW6zooEL4g2SMW5pf12GUbrNyZ17osTLrap7wXiSSjf';
const TIP = 1_000_000;

const pollCalls = (poll: typeof oldest | typeof recent | typeof endless) =>
  [poll.deployment, poll.addPoll, ...poll.votes] as unknown as MiddlewareTx[];
const delegationCalls = [
  ...mainnet.delegations,
  mainnet.revertedDelegation,
] as unknown as MiddlewareTx[];

/**
 * Mainnet transactions served by a stand-in middleware, read back through the
 * public API. Only the node is stubbed.
 */
d('Governance, from the chain to the API (integration)', () => {
  let db: IsolatedDb;
  let app: INestApplication;
  let middleware: Awaited<ReturnType<typeof startFakeMiddleware>>;

  const getBalance = jest.fn();
  const ae = {
    sdk: {
      getContext: () => ({
        onNode: { getContract: async () => ({ active: true }) },
      }),
      getBalance,
      getHeight: async () => TIP,
    },
  } as unknown as AeSdkService;

  const serve = async (chain: MiddlewareTx[]) => {
    middleware = await startFakeMiddleware(chain);
  };

  const boot = async () => {
    const txs = db.dataSource.getRepository(Tx);
    const config = new ConfigService({
      mdw: { middlewareUrl: middleware.url },
    });
    const polls = new GovernancePollRegistry(txs);
    await polls.onModuleInit();
    return bootIndexer(db.dataSource, config, [
      new GovernancePlugin(
        txs,
        db.dataSource.getRepository(PluginSyncState),
        new GovernancePluginSyncService(ae, txs, polls, config),
        config,
        polls,
      ),
    ]);
  };

  const get = async (path: string) =>
    (await request(app.getHttpServer()).get(path).expect(200)).body;
  const storedHashes = async () =>
    (await db.dataSource.getRepository(Tx).find()).map((tx) => tx.hash).sort();

  beforeAll(async () => {
    Logger.overrideLogger(false);
    const views = [
      GovernanceDelegation,
      GovernancePoll,
      GovernancePollVote,
      GovernanceRevokedDelegation,
    ];
    db = await createIsolatedDatabase({
      entities: [...INDEXER_ENTITIES, ...views],
      migrations: [],
    });
    await db.dataSource.synchronize();
    app = await startHttpApp({
      controllers: [GovernanceDelegationsController, GovernanceVotesController],
      providers: [
        GovernanceDelegationService,
        GovernanceVoteService,
        { provide: AeSdkService, useValue: ae },
        ...repositories(db.dataSource, ...views),
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop();
  }, 60_000);

  beforeEach(async () => {
    getBalance.mockResolvedValue('12.5');
    await db.dataSource.query('TRUNCATE txs, plugin_sync_state');
  });

  afterEach(() => middleware.stop());

  describe('polls', () => {
    it('are listed with the question, options, author and closing height they were deployed with', async () => {
      await serve(pollCalls(recent));

      await (await boot()).sync(1, TIP, 'forward');

      const { items } = await get('/governance/votes');
      expect(items).toEqual([
        expect.objectContaining({
          poll_address: RECENT_POLL,
          poll_seq_id: '108',
          author: recent.deployment.tx.caller_id,
          metadata: expect.objectContaining({
            title: 'Test',
            description: 'just testing',
            link: 'https://forum.aeternity.com',
          }),
          vote_options: [
            { key: 0, val: 'yes' },
            { key: 1, val: 'no' },
          ],
          create_height: 909362,
          close_height: 909382,
        }),
      ]);
    });

    it('are listed when the middleware does not decode what an old contract was deployed with', async () => {
      await serve(pollCalls(oldest));

      await (await boot()).sync(1, TIP, 'forward');

      // What the contract itself answers to `get_state`.
      const { items } = await get('/governance/votes');
      expect(items).toEqual([
        expect.objectContaining({
          poll_address: OLDEST_POLL,
          poll_seq_id: '0',
          author: 'ak_y87WkN4C4QevzjTuEYHg6XLqiWx3rjfYDFLBmZiqiro5mkRag',
          metadata: expect.objectContaining({
            title: 'Test Mainnet',
            description: 'Testing Governance on Mainnet',
            link: 'https://aeternity.com/',
          }),
          vote_options: [
            { key: 0, val: 'Works' },
            { key: 1, val: "Doesn't Work" },
          ],
          create_height: 164583,
          close_height: 165543,
        }),
      ]);
    });

    it('stay open when they were deployed without a closing height', async () => {
      await serve(pollCalls(endless));

      await (await boot()).sync(1, TIP, 'forward');

      const { items } = await get('/governance/votes?status=open');
      expect(items).toEqual([
        expect.objectContaining({
          poll_seq_id: '77',
          metadata: expect.objectContaining({ title: '🔥🔥🔥🔥🔥' }),
          close_height: null,
        }),
      ]);
    });

    it('are offered to the popular feed with their votes as engagement', async () => {
      await serve(pollCalls(recent));
      await (await boot()).sync(1, TIP, 'forward');
      const ranking = new GovernancePopularRankingService(
        db.dataSource.getRepository(GovernancePoll),
      );
      const polledAt = recent.addPoll.micro_time;

      expect(await ranking.getRankingCandidates('all', null, 10)).toEqual([
        expect.objectContaining({
          id: 'poll:108',
          type: 'poll',
          content: 'Test - just testing',
          sender_address: recent.deployment.tx.caller_id,
          created_at: new Date(polledAt),
          total_comments: 2,
        }),
      ]);
      expect(
        await ranking.getRankingCandidates('7d', new Date(polledAt + 1), 10),
      ).toEqual([]);
    });
  });

  describe('votes', () => {
    // On chain one account voted 0, 1 and 0 again; the other voted and revoked.
    const tally = expect.objectContaining({
      votes_count: 1,
      votes_count_by_option: { '0': 1 },
      votes_revoked_count: 1,
    });

    it('count once per account, by the last vote it did not revoke', async () => {
      await serve(pollCalls(oldest));

      await (await boot()).sync(1, TIP, 'forward');

      const { poll, votes } = await get(`/governance/votes/${OLDEST_POLL}`);
      expect(poll).toEqual(tally);
      expect(
        votes.map((vote: any) => [
          vote.function,
          vote.data.voter,
          vote.data.option,
        ]),
      ).toEqual(
        oldest.votes.map(({ tx }) => [
          tx.function,
          tx.caller_id,
          (tx.arguments as Array<{ value: number }>)[0]?.value,
        ]),
      );
    });

    // Newest first, the votes arrive before anything says their contract is a poll.
    it('are not lost to a backfill that meets them before their poll', async () => {
      await serve(pollCalls(oldest));

      await (await boot()).sync(1, TIP, 'backward');
      await (await boot()).refreshStored();

      const { poll } = await get(`/governance/votes/${OLDEST_POLL}`);
      expect(poll).toEqual(tally);
    });

    it('on contracts nobody registered as a poll are not stored', async () => {
      await serve(oldest.votes as unknown as MiddlewareTx[]);

      await (await boot()).sync(1, TIP, 'forward');

      expect(await storedHashes()).toEqual([]);
    });
  });

  describe('delegations', () => {
    beforeEach(async () => {
      await serve(delegationCalls);
      await (await boot()).sync(1, TIP, 'forward');
    });

    // The account revoked and delegated again within one block.
    it('are listed until revoked, and a new one outlives the revocation before it', async () => {
      const { items } = await get('/governance/delegations');

      expect(items).toEqual([
        expect.objectContaining({
          hash: secondDelegation.hash,
          delegator: DELEGATOR,
          delegatee: secondDelegation.tx.arguments[0].value,
          revoked: false,
        }),
      ]);
    });

    it('say when and by which transaction they were revoked', async () => {
      const { items } = await get(
        '/governance/delegations?includeRevoked=true',
      );

      expect(items).toEqual([
        expect.objectContaining({
          hash: secondDelegation.hash,
          revoked: false,
        }),
        expect.objectContaining({
          hash: firstDelegation.hash,
          revoked: true,
          revoked_hash: revocation.hash,
          revoked_block_height: revocation.block_height,
          revoked_at: new Date(revocation.micro_time).toISOString(),
        }),
      ]);
    });

    it('show as history to both sides, oldest first', async () => {
      const history = async (account: string) =>
        (await get(`/governance/delegations/${account}`)).map(
          (entry: any) => entry.hash,
        );

      expect(await history(DELEGATOR)).toEqual([
        firstDelegation.hash,
        revocation.hash,
        secondDelegation.hash,
      ]);
      expect(await history(firstDelegation.tx.arguments[0].value)).toEqual([
        firstDelegation.hash,
      ]);
    });

    it('that the contract refused do not count', async () => {
      const refused = mainnet.revertedDelegation;

      expect(await storedHashes()).toContain(refused.hash);
      expect(
        await get(`/governance/delegations/${refused.tx.caller_id}`),
      ).toEqual([]);
    });
  });

  describe('the pass over stored transactions', () => {
    // Until 2026-09-15 no event was recognised, and the empty result was stored.
    const storeWithoutEvents = (txs: MiddlewareTx[]) =>
      db.dataSource.getRepository(Tx).save(
        txs.map((tx) => ({
          ...toMdwTx(camelcaseKeysDeep(tx) as unknown as ITransaction),
          logs: { governance: { _version: 2, data: [] } },
        })),
      );
    const votes = async () =>
      (await get(`/governance/votes/${OLDEST_POLL}`)).votes;

    it('recovers polls, votes and delegations that an older version stored without their events', async () => {
      await serve([...pollCalls(oldest), ...delegationCalls]);
      await storeWithoutEvents([
        oldest.addPoll,
        ...mainnet.delegations,
      ] as unknown as MiddlewareTx[]);

      await (await boot()).refreshStored();

      const { poll } = await get(`/governance/votes/${OLDEST_POLL}`);
      expect(poll).toMatchObject({
        metadata: { title: 'Test Mainnet' },
        votes_count: 1,
        votes_count_by_option: { '0': 1 },
      });
      const { items } = await get('/governance/delegations');
      expect(items.map((item: any) => item.hash)).toEqual([
        secondDelegation.hash,
      ]);
    });

    // Until 2026-04-21 every transaction was stored, whatever it called.
    it('leaves out what was called on the registry of someone else', async () => {
      const elsewhere = (tx: object) =>
        JSON.parse(
          JSON.stringify(tx).replaceAll(oldest.addPoll.tx.contract_id, OTHER),
        );
      await serve(pollCalls(oldest));
      await storeWithoutEvents(
        [oldest.addPoll, firstDelegation].map(elsewhere),
      );

      await (await boot()).refreshStored();

      expect((await get('/governance/votes')).items).toEqual([]);
      expect((await get('/governance/delegations')).items).toEqual([]);
    });

    it('fetches at the next start the votes that an outage kept back', async () => {
      await serve(pollCalls(oldest));
      await storeWithoutEvents([oldest.addPoll] as unknown as MiddlewareTx[]);
      middleware.goDown(
        ({ searchParams }) =>
          searchParams.get('contract') === OLDEST_POLL &&
          searchParams.has('cursor'),
      );
      await (await boot()).refreshStored();
      expect(await votes()).toHaveLength(2);

      middleware.goDown(() => false);
      await (await boot()).refreshStored();

      expect(await votes()).toHaveLength(oldest.votes.length);
      const { poll } = await get(`/governance/votes/${OLDEST_POLL}`);
      expect(poll).toMatchObject({ votes_count: 1, votes_revoked_count: 1 });
    });

    it('finishes what a restart interrupted', async () => {
      const chain = [oldest.deployment, oldest.addPoll] as unknown[];
      await serve(chain as MiddlewareTx[]);
      await (await boot()).sync(1, TIP, 'forward');
      // Of the votes, one was fetched and none decoded.
      chain.push(...oldest.votes);
      await db.dataSource
        .getRepository(Tx)
        .save(toMdwTx(camelcaseKeysDeep(oldest.votes[0]) as any));

      await (await boot()).refreshStored();

      expect(await votes()).toHaveLength(oldest.votes.length);
    });

    it('keeps the balances of old votes while the node is down, and reads missing ones once it is back', async () => {
      const balances = async () =>
        new Set((await votes()).map((vote: any) => vote.data.voter_balance));
      const readAgain = async () => {
        await db.dataSource.query(
          `UPDATE txs SET data = jsonb_set(data, '{governance,_version}', '2')`,
        );
        await (await boot()).refreshStored();
      };
      const cast = oldest.votes.filter(({ tx }) => tx.function === 'vote');
      await serve([
        oldest.deployment,
        oldest.addPoll,
        ...cast,
      ] as unknown as MiddlewareTx[]);
      getBalance.mockRejectedValue(new Error('node unavailable'));
      await (await boot()).sync(1, TIP, 'forward');
      expect(await balances()).toEqual(new Set(['0']));

      getBalance.mockResolvedValue('12.5');
      await readAgain();
      expect(await balances()).toEqual(new Set(['12.5']));

      getBalance.mockRejectedValue(new Error('node unavailable'));
      await readAgain();
      expect(await balances()).toEqual(new Set(['12.5']));
    });
  });
});
