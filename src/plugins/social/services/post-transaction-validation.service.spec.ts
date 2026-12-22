import { ConfigService } from '@nestjs/config';
import {
  ACTIVE_NETWORK_ID,
  NETWORK_ID_MAINNET,
  NETWORK_ID_TESTNET,
} from '@/configs/network';
import { Tx } from '@/mdw-sync/entities/tx.entity';
import { POST_CONTRACTS_BY_NETWORK } from '@/social/config/post-contracts.config';
import socialConfig from '../config/post-contracts.config';
import { PostTransactionValidationService } from './post-transaction-validation.service';

/**
 * Decides which chain transactions may become posts. Driven through the
 * plugin's real `social` config, so a call to the active network's posting
 * contract is accepted and anything else is turned away before it is parsed.
 */

const [ACTIVE_CONTRACT] = POST_CONTRACTS_BY_NETWORK[ACTIVE_NETWORK_ID];
const [OTHER_NETWORK_CONTRACT] =
  POST_CONTRACTS_BY_NETWORK[
    ACTIVE_NETWORK_ID === NETWORK_ID_MAINNET
      ? NETWORK_ID_TESTNET
      : NETWORK_ID_MAINNET
  ];

function postCall(overrides: Partial<Tx> = {}): Tx {
  return {
    hash: 'th_post',
    micro_time: '1700000000000',
    contract_id: ACTIVE_CONTRACT.contractAddress,
    caller_id: 'ak_author',
    function: 'create_community_post',
    raw: { arguments: [{ type: 'string', value: 'gm #superhero' }] },
    ...overrides,
  } as Tx;
}

function setup(
  configTree: Record<string, unknown> = { social: socialConfig() },
) {
  const indexed = new Set<string>();
  const posts = {
    findOne: async ({ where }: { where: { tx_hash: string } }) =>
      indexed.has(where.tx_hash) ? { tx_hash: where.tx_hash } : null,
  };
  const service = new PostTransactionValidationService(
    posts as any,
    new ConfigService(configTree),
  );
  return { service, indexed };
}

describe('PostTransactionValidationService', () => {
  it("accepts a call to the active network's posting contract", async () => {
    const { service } = setup();

    await expect(service.validateTransaction(postCall())).resolves.toEqual({
      isValid: true,
      contract: ACTIVE_CONTRACT,
      postExists: false,
    });
  });

  it('accepts contract and caller that only appear in the raw transaction', async () => {
    const { service } = setup();
    const tx = postCall({
      contract_id: undefined,
      caller_id: undefined,
      raw: {
        contractId: ACTIVE_CONTRACT.contractAddress,
        callerId: 'ak_author',
        arguments: [],
      },
    });

    await expect(service.validateTransaction(tx)).resolves.toMatchObject({
      isValid: true,
      contract: ACTIVE_CONTRACT,
    });
  });

  it('flags a transaction that is already a post, so a replay does not duplicate it', async () => {
    const { service, indexed } = setup();
    indexed.add('th_post');

    await expect(
      service.validateTransaction(postCall()),
    ).resolves.toMatchObject({
      isValid: true,
      postExists: true,
    });
  });

  it.each([
    {
      contract: "the other network's posting contract",
      id: OTHER_NETWORK_CONTRACT.contractAddress,
    },
    { contract: 'an unrelated contract', id: 'ct_someOtherDapp' },
  ])('rejects a call to $contract', async ({ id }) => {
    const { service } = setup();

    await expect(
      service.validateTransaction(postCall({ contract_id: id })),
    ).resolves.toEqual({
      isValid: false,
      error: 'Missing contract ID or unsupported contract',
    });
  });

  it.each([
    { as: 'empty', tree: { social: { contracts: [] } } },
    { as: 'missing', tree: {} },
  ])('accepts nothing when the contract list is $as', async ({ tree }) => {
    const { service } = setup(tree);

    await expect(
      service.validateTransaction(postCall()),
    ).resolves.toMatchObject({
      isValid: false,
    });
  });

  it.each([
    { missing: 'the hash', tx: postCall({ hash: '' }) },
    { missing: 'the micro time', tx: postCall({ micro_time: '' }) },
    {
      missing: 'the contract',
      tx: postCall({ contract_id: undefined, raw: { arguments: [] } }),
    },
    {
      missing: 'the caller',
      tx: postCall({ caller_id: undefined, raw: { arguments: [] } }),
    },
    { missing: 'the call arguments', tx: postCall({ raw: {} }) },
    { missing: 'the raw transaction', tx: postCall({ raw: null }) },
    { missing: 'everything', tx: null as unknown as Tx },
  ])('rejects a transaction missing $missing', async ({ tx }) => {
    const { service } = setup();

    await expect(service.validateTransaction(tx)).resolves.toEqual({
      isValid: false,
      error: 'Invalid transaction structure',
    });
  });
});
