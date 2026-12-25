import 'dotenv/config';
import { encode, Encoding } from '@aeternity/aepp-sdk';
import { FactoryProvider, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PluginFailedTransaction } from '@/mdw-sync/entities/plugin-failed-transaction.entity';
import { PluginSyncState } from '@/mdw-sync/entities/plugin-sync-state.entity';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { createIsolatedDatabase, IsolatedDb } from '@/test/harness/db';
import {
  MiddlewareTx,
  startFakeMiddleware,
} from '@/test/harness/fake-middleware';
import { bootIndexer, INDEXER_ENTITIES } from '@/test/harness/indexer';
import { getPluginProvider } from '.';
import { AddressLinksPlugin } from './address-links/address-links.plugin';
import { BasePluginSyncService } from './base-plugin-sync.service';
import { BclAffiliationPlugin } from './bcl-affiliation/bcl-affiliation.plugin';
import { BclPlugin } from './bcl/bcl.plugin';
import { DexPlugin } from './dex/dex.plugin';
import { GovernancePlugin } from './governance/governance.plugin';
import { SocialTippingPlugin } from './social-tipping/social-tipping.plugin';
import socialConfig from './social/config/post-contracts.config';
import { SocialPlugin } from './social/social.plugin';

// The addresses below are mainnet ones, whatever network .env selects.
jest.mock('@/configs/network', () => {
  const actual = jest.requireActual('@/configs/network');
  return {
    ...actual,
    ACTIVE_NETWORK_ID: actual.NETWORK_ID_MAINNET,
    ACTIVE_NETWORK: actual.NETWORK_MAINNET,
  };
});

const LINKS = 'ct_2AfnEfCSZCTEkxL5Yoi4Yfq6fF7YapHRaFKDJK3THMXMBspp5z';
jest.mock('./address-links/address-links.constants', () => ({
  ...jest.requireActual('./address-links/address-links.constants'),
  ADDRESS_LINK_CONTRACT_ADDRESS:
    'ct_2AfnEfCSZCTEkxL5Yoi4Yfq6fF7YapHRaFKDJK3THMXMBspp5z',
}));

const d = process.env.DB_HOST ? describe : describe.skip;

// Mainnet addresses, written out so that a wrong one in the config fails here.
const FACTORY = 'ct_25cqTw85wkF5cbcozmHHUCuybnfH9WaRZXSgEcNNXG9LsCJWTN';
const POSTS = 'ct_2Hyt9ZxzXra5NAzhePkRsDPDWppoatVD7CtHnUoHVbuehwR8Nb';
const DEX_ROUTER = 'ct_azbNZ1XrPjXfqBqbAh1ffLNTQ1sbnuUDFvJrXjYz7JQA1saQ3';
const INVITATIONS = 'ct_2GG42rs2FDPTXuUCWHMn98bu5Ab6mgNxY7KdGAKUNsrLqutNxZ';
const GOVERNANCE = 'ct_ouZib4wT9cNwgRA1pxgA63XEUd8eQRrG8PcePDEYogBc1VYTq';
// Every token has its own sale contract.
const A_SALE = 'ct_2wF4PTuQveiqz8YMfV84iBw3jjh6Zc1ewVz1ssTFtHu1JsZNgJ';
const ANOTHER_SALE = 'ct_pgfPnDieqi1ztwChN4k9wVc8aKkDpydu3x7gEQZxzbShRxdEn';
const STRANGER = 'ct_J3zBY8xxjsRr3QojETNw48Eb38fjvEuJKkQ6KzECvubvEcvCa';

const call = (contract_id: string, fn: string) => ({
  type: 'ContractCallTx',
  contract_id,
  function: fn,
});
const spend = (payload: string, recipient_id = 'ak_receiver') => ({
  type: 'SpendTx',
  sender_id: 'ak_sender',
  recipient_id,
  payload: encode(Buffer.from(payload), Encoding.Bytearray),
});

const WANTED: Array<[plugin: string, what: string, tx: MiddlewareTx['tx']]> = [
  ['bcl', 'a token creation', call(FACTORY, 'create_community')],
  ['bcl', 'a buy', call(A_SALE, 'buy')],
  ['bcl', 'a sell', call(ANOTHER_SALE, 'sell')],
  ['social', 'a post', call(POSTS, 'post_without_tip')],
  ['social-tipping', 'a tip to a post', spend('TIP_POST:13132_v3')],
  ['social-tipping', 'a tip to a profile', spend('TIP_PROFILE')],
  ...[
    'swap_exact_tokens_for_tokens',
    'swap_tokens_for_exact_tokens',
    'swap_exact_ae_for_tokens',
    'swap_exact_tokens_for_ae',
    'swap_ae_for_exact_tokens',
    'swap_tokens_for_exact_ae',
    'add_liquidity',
    'add_liquidity_ae',
    'remove_liquidity',
    'remove_liquidity_ae',
  ].map((fn): (typeof WANTED)[number] => ['dex', fn, call(DEX_ROUTER, fn)]),
  ...[
    'register_invitation_code',
    'redeem_invitation_code',
    'revoke_invitation_code',
  ].map((fn): (typeof WANTED)[number] => [
    'bcl-affiliation',
    fn,
    call(INVITATIONS, fn),
  ]),
  ['governance', 'a new poll', call(GOVERNANCE, 'add_poll')],
  ['governance', 'a delegation', call(GOVERNANCE, 'delegate')],
  ...['link', 'unlink', 'link_principal', 'unlink_principal'].map(
    (fn): (typeof WANTED)[number] => ['address-links', fn, call(LINKS, fn)],
  ),
];

const IGNORED: Array<[what: string, tx: MiddlewareTx['tx']]> = [
  ['a plain transfer', spend('')],
  ['a transfer that only mentions a tip', spend('see TIP_POST:1_v3')],
  ['a tip to oneself', spend('TIP_PROFILE', 'ak_sender')],
  ['a post on another contract', call(STRANGER, 'post_without_tip')],
  ['a swap on another router', call(STRANGER, 'swap_exact_ae_for_tokens')],
  [
    'an invitation on another contract',
    call(STRANGER, 'redeem_invitation_code'),
  ],
  ['a link on another contract', call(STRANGER, 'link')],
  ['a vote on a contract that is no poll', call(STRANGER, 'vote')],
  ['a withdrawal of invitation rewards', call(INVITATIONS, 'withdraw')],
  ['a deployment', { type: 'ContractCreateTx', contract_id: STRANGER }],
];

/** Stands in for what a plugin does with its transactions. */
class RecordingSync extends BasePluginSyncService {
  protected readonly logger = new Logger(RecordingSync.name);
  readonly handled: string[] = [];
  refused?: string;

  constructor() {
    super({} as any);
  }

  async processTransaction(tx: Tx) {
    if (tx.hash === this.refused) throw new Error('node unavailable');
    this.handled.push(tx.hash);
  }
}

/** The plugins as registered in production, with their real filters. */
d('Which transactions are indexed, and by which plugin (integration)', () => {
  let db: IsolatedDb;
  let middleware: Awaited<ReturnType<typeof startFakeMiddleware>>;
  let syncs: Record<string, RecordingSync>;

  const hashOf = (what: string) => `th_${what.replace(/\W/g, '_')}`;
  const chain = [
    ...WANTED.map(([, what, tx]) => ({ what, tx })),
    ...IGNORED,
  ].map((entry, i): MiddlewareTx => {
    const { what, tx } = Array.isArray(entry)
      ? { what: entry[0], tx: entry[1] }
      : entry;
    return {
      hash: hashOf(what),
      block_hash: 'mh_1',
      block_height: 1_400_000,
      micro_index: i,
      micro_time: 1_797_000_000_000 + i,
      tx,
    };
  });

  const boot = async () => {
    const txs = db.dataSource.getRepository(Tx);
    const states = db.dataSource.getRepository(PluginSyncState);
    const config = new ConfigService({
      mdw: { middlewareUrl: middleware.url },
      social: socialConfig(),
    });
    syncs = {};
    const sync = (name: string) => (syncs[name] = new RecordingSync()) as any;
    const none = {} as any;
    const plugins = new Map<unknown, unknown>([
      [BclPlugin, new BclPlugin(txs, states, none, sync('bcl'), none, none)],
      [SocialPlugin, new SocialPlugin(txs, states, sync('social'), config)],
      [DexPlugin, new DexPlugin(txs, states, sync('dex'))],
      [
        SocialTippingPlugin,
        new SocialTippingPlugin(txs, states, sync('social-tipping')),
      ],
      [
        BclAffiliationPlugin,
        new BclAffiliationPlugin(txs, states, sync('bcl-affiliation')),
      ],
      [
        GovernancePlugin,
        new GovernancePlugin(txs, states, sync('governance'), config, {
          has: () => false,
        } as any),
      ],
      [
        AddressLinksPlugin,
        new AddressLinksPlugin(txs, states, sync('address-links')),
      ],
    ]);
    const { inject, useFactory } = getPluginProvider() as FactoryProvider;
    // The others have specs of their own; here they want nothing.
    const others = (_: unknown, i: number) => ({
      name: `other-${i}`,
      version: 1,
      startFromHeight: () => 0,
      filters: () => [],
    });
    const registered = useFactory(
      ...inject!.map((token, i) => plugins.get(token) ?? others(token, i)),
    );
    return bootIndexer(db.dataSource, config, registered);
  };

  const handledBy = (hash: string) =>
    Object.keys(syncs).filter((name) => syncs[name].handled.includes(hash));

  beforeAll(async () => {
    Logger.overrideLogger(false);
    db = await createIsolatedDatabase({
      entities: INDEXER_ENTITIES,
      migrations: [],
    });
    await db.dataSource.synchronize();
    middleware = await startFakeMiddleware(chain, 10);
  }, 60_000);

  afterAll(async () => {
    await middleware?.stop();
    await db?.drop();
  }, 60_000);

  describe('one pass over a block with all of them', () => {
    let stored: string[];

    beforeAll(async () => {
      await (await boot()).sync(1_400_000, 1_400_000, 'forward');
      stored = (await db.dataSource.getRepository(Tx).find()).map(
        (tx) => tx.hash,
      );
    });

    it.each(WANTED)('gives %s: %s', (plugin, what) => {
      expect(handledBy(hashOf(what))).toEqual([plugin]);
      expect(stored).toContain(hashOf(what));
    });

    it.each(IGNORED)('neither stores nor hands out %s', (what) => {
      expect(handledBy(hashOf(what))).toEqual([]);
      expect(stored).not.toContain(hashOf(what));
    });
  });

  it('keeps a transaction its plugin failed on for a retry, and goes on with the rest', async () => {
    const indexer = await boot();
    const failing = hashOf('a buy');
    syncs.bcl.refused = failing;

    await indexer.sync(1_400_000, 1_400_000, 'forward');

    const parked = await db.dataSource
      .getRepository(PluginFailedTransaction)
      .find();
    expect(parked).toEqual([
      expect.objectContaining({
        plugin_name: 'bcl',
        tx_hash: failing,
        error_message: 'node unavailable',
      }),
    ]);
    expect(Object.values(syncs).flatMap(({ handled }) => handled)).toHaveLength(
      WANTED.length - 1,
    );
  });
});
