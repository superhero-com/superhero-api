import { Contract, Encoded } from '@aeternity/aepp-sdk';
import {
  SocialGraphReader,
  decimal,
  decodeGraphCursor,
  encodeGraphCursor,
} from './social-graph-reader';

const identity = {
  network: 'ae_dev',
  contract: 'ct_abc' as Encoded.ContractAddress,
};
const top = 'kh_abc' as Encoded.KeyBlockHash;
const cursor = {
  ...identity,
  version: 2 as const,
  account: 'ak_abc',
  direction: 'followers' as const,
  top,
  offset: '100',
};

describe('Social graph read boundaries', () => {
  afterEach(() => jest.restoreAllMocks());
  it('distinguishes missing-account funding from the contract minimum at the same block', async () => {
    const account = jest.fn();
    const dry = jest.fn();
    const reader = new SocialGraphReader(
      {
        getTopHeader: async () => ({ hash: top, height: 10 }),
        getAccountByPubkeyAndHash: account,
        protectedDryRunTxs: dry,
      } as any,
      identity,
    );
    const policy = jest.fn().mockResolvedValue({
      decodedResult: [{ minimum_balance: 1n }, 3n, null],
    });
    (reader as any).contract = Promise.resolve({ get_policy: policy });
    const check = (action = 'follow') =>
      reader.precheck(action, 'ak_a', 'ak_b');
    const missing = {
      statusCode: 404,
      response: { parsedBody: { reason: 'Account not found' } },
    };
    account.mockRejectedValue(missing);
    await expect(check()).resolves.toMatchObject({
      reason: 'LOW_BALANCE',
      suggested_http_status: 409,
      gas_used: null,
    });
    expect(account).toHaveBeenCalledWith('ak_a', top);
    expect(policy).toHaveBeenCalledWith({ top, callStatic: true });
    await expect(check('unfollow')).resolves.toMatchObject({
      reason: 'INSUFFICIENT_NETWORK_FUNDS',
      suggested_http_status: 422,
    });
    account.mockRejectedValueOnce({
      statusCode: 404,
      message: 'v3/accounts/ak_a/hash/kh_abc error: Account not found',
    });
    await expect(check()).resolves.toMatchObject({ reason: 'LOW_BALANCE' });
    account.mockRejectedValueOnce({
      statusCode: 404,
      response: { parsedBody: { reason: 'Block not found' } },
    });
    await expect(check()).rejects.toMatchObject({ status: 503 });
    account.mockRejectedValueOnce({ ...missing, statusCode: 503 });
    await expect(check()).rejects.toMatchObject({ status: 503 });
    policy.mockResolvedValue({ decodedResult: [{ minimum_balance: 0n }, 4n] });
    await expect(check()).resolves.toMatchObject({
      reason: 'INSUFFICIENT_NETWORK_FUNDS',
      suggested_http_status: 422,
      config_version: '4',
      gas_used: null,
    });
    expect(dry).not.toHaveBeenCalled();
  });
  it('reports the follow minimum before network funds when the caller cannot pay the dry-run', async () => {
    const dry = jest.fn().mockResolvedValue({
      results: [
        {
          type: 'contract_call',
          result: 'error',
          reason: 'Internal error:\n  insufficient_funds\n',
        },
      ],
    });
    const reader = new SocialGraphReader(
      {
        getTopHeader: async () => ({ hash: top, height: 10 }),
        getAccountByPubkeyAndHash: async () => ({
          kind: 'basic',
          nonce: 3,
          balance: 5n,
        }),
        protectedDryRunTxs: dry,
      } as any,
      identity,
    );
    const policy = jest.fn().mockResolvedValue({
      decodedResult: [{ minimum_balance: 6n }, 3n, null],
    });
    (reader as any).contract = Promise.resolve({
      _name: 'SocialContract',
      _calldata: { encode: () => 'cb_encoded' },
      get_policy: policy,
    });
    const check = (action = 'follow') =>
      reader.precheck(action, 'ak_a', 'ak_b');
    await expect(check()).resolves.toMatchObject({
      simulation: 'rejected',
      reason: 'LOW_BALANCE',
      suggested_http_status: 409,
      gas_used: null,
    });
    await expect(check('block')).resolves.toMatchObject({
      reason: 'INSUFFICIENT_NETWORK_FUNDS',
      suggested_http_status: 422,
    });
    policy.mockResolvedValue({
      decodedResult: [{ minimum_balance: 5n }, 4n, null],
    });
    await expect(check()).resolves.toMatchObject({
      reason: 'INSUFFICIENT_NETWORK_FUNDS',
      suggested_http_status: 422,
      config_version: '4',
      gas_used: null,
    });
    expect(dry).toHaveBeenCalledTimes(3);
  });

  it('refreshes adjustable policy while pinning every component to one block and keeping integers exact', async () => {
    const amount = 2n ** 100n;
    const config = {
      max_following: 10000n,
      max_blocked: 100n,
      follow_cooldown: 2n,
      minimum_balance: amount,
      cleanup_grace: 5n,
    };
    const policy = jest
      .fn()
      .mockResolvedValueOnce({ decodedResult: [config, 1n, [config, 580n]] })
      .mockResolvedValueOnce({
        decodedResult: [{ ...config, minimum_balance: amount + 1n }, 2n, null],
      });
    const owner = jest
      .fn()
      .mockResolvedValue({ decodedResult: ['ak_owner', 'ak_next'] });
    const lifecycle = jest
      .fn()
      .mockResolvedValue({ decodedResult: ['ak_next', 590n, false, false] });
    const source = jest
      .fn()
      .mockResolvedValue({ decodedResult: [null, 'ak_legacy'] });
    const reader = new SocialGraphReader(
      { getCurrentKeyBlock: async () => ({ hash: top, height: 100 }) } as any,
      identity,
    );
    (reader as any).contract = Promise.resolve({
      get_policy: policy,
      get_owner: owner,
      get_lifecycle: lifecycle,
      get_import_source: source,
    });
    expect(await reader.policy()).toMatchObject({
      config: { minimum_balance: amount.toString() },
      config_version: '1',
      pending_config: {
        config: { minimum_balance: amount.toString() },
        activation_height: '580',
      },
      successor: 'ct_next',
      legacy_source: 'ct_legacy',
    });
    expect(await reader.policy()).toMatchObject({
      config: { minimum_balance: (amount + 1n).toString() },
      config_version: '2',
      pending_config: null,
    });
    for (const read of [policy, owner, lifecycle, source]) {
      expect(read).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenLastCalledWith({ top, callStatic: true });
    }
  });
  it('keeps large integers exact and rejects rounded numeric input', () => {
    expect(decimal(2n ** 100n)).toBe('1267650600228229401496703205376');
    expect(() => decimal(Number.MAX_SAFE_INTEGER + 1)).toThrow();
    expect(() => decimal('-1')).toThrow();
  });
  it('reads current microblock policy for signing while keeping snapshot policy at the key block', async () => {
    const micro = 'mh_abc';
    const node = {
      getCurrentKeyBlock: jest
        .fn()
        .mockResolvedValue({ hash: top, height: 100 }),
      getTopHeader: jest.fn().mockResolvedValue({ hash: micro, height: 100 }),
    };
    const contract = {
      get_policy: jest.fn(async ({ top: hash }) => ({
        decodedResult: [{}, hash === micro ? 2n : 1n, null],
      })),
      get_owner: jest.fn(async () => ({ decodedResult: ['ak_owner', null] })),
      get_lifecycle: jest.fn(async ({ top: hash }) => ({
        decodedResult: [null, 0n, hash === micro, false],
      })),
      get_import_source: jest.fn(async () => ({ decodedResult: [null, null] })),
    };
    const reader = new SocialGraphReader(node as any, identity);
    (reader as any).contract = Promise.resolve(contract);
    expect(await reader.policy('top')).toMatchObject({
      block_hash: micro,
      config_version: '2',
      frozen: true,
    });
    for (const read of Object.values(contract)) {
      expect(read).toHaveBeenLastCalledWith({ top: micro, callStatic: true });
    }
    expect(node.getTopHeader).toHaveBeenCalledTimes(1);
    expect(node.getCurrentKeyBlock).not.toHaveBeenCalled();
    expect(await reader.policy()).toMatchObject({
      block_hash: top,
      config_version: '1',
      frozen: false,
    });
  });
  it('binds cursor to network, contract, account, direction and snapshot', () => {
    const token = encodeGraphCursor(cursor);
    expect(decodeGraphCursor(token, cursor)).toEqual(cursor);
    for (const patch of [
      { network: 'ae_mainnet' },
      { contract: 'ct_other' },
      { account: 'ak_other' },
      { direction: 'blocked' },
    ]) {
      expect(() =>
        decodeGraphCursor(token, { ...cursor, ...patch } as any),
      ).toThrow();
    }
  });
  it('rejects unknown bytecode before constructing any contract reader', async () => {
    const initialize = jest.spyOn(Contract, 'initialize');
    const node = {
      getStatus: async () => ({ networkId: 'ae_dev' }),
      getContractCode: async () => ({ bytecode: 'unknown' }),
    };
    await expect(
      new SocialGraphReader(node as any, identity).policy(),
    ).rejects.toThrow('bytecode');
    expect(initialize).not.toHaveBeenCalled();
  });
  it('does not stop on empty sparse pages and pins continuation to the same block', async () => {
    const page = jest.fn().mockResolvedValue({
      decodedResult: { items: [], next_cursor: 100n, end_cursor: 200n },
    });
    const reader = new SocialGraphReader(
      { getCurrentKeyBlock: async () => ({ hash: top }) } as any,
      identity,
    );
    // The identity boundary is tested separately; inject only the read-only contract instance.
    (reader as any).contract = Promise.resolve({ get_followers_page: page });
    const result = await reader.page('followers', 'ak_abc', 100);
    expect(result.items).toEqual([]);
    expect(result.next_cursor).not.toBeNull();
    expect(page).toHaveBeenCalledWith('ak_abc', 0n, 100, {
      top,
      callStatic: true,
    });
    page.mockResolvedValue({
      decodedResult: { items: [], next_cursor: 200n, end_cursor: 200n },
    });
    expect(
      (await reader.page('followers', 'ak_abc', 100, result.next_cursor))
        .next_cursor,
    ).toBeNull();
    expect(page).toHaveBeenLastCalledWith('ak_abc', 100n, 100, {
      top,
      callStatic: true,
    });
  });
  it('rejects stalled pages instead of creating an endless continuation', async () => {
    const reader = new SocialGraphReader(
      { getCurrentKeyBlock: async () => ({ hash: top }) } as any,
      identity,
    );
    (reader as any).contract = Promise.resolve({
      export_page: async () => ({
        decodedResult: { items: [], next_cursor: 0n, end_cursor: 5n },
      }),
    });
    await expect(reader.page('export', '', 100)).rejects.toThrow('progress');
  });
});

describe('Social graph tip policy', () => {
  const setup = () => {
    const node = {
      getTopHeader: jest
        .fn()
        .mockResolvedValue({ hash: 'mh_one', height: 100 }),
    };
    const contract = {
      get_policy: jest.fn(async ({ top: hash }) => ({
        decodedResult: [
          { max_following: 10n },
          hash === 'mh_one' ? 1n : 2n,
          null,
        ],
      })),
      get_owner: jest.fn(async () => ({ decodedResult: ['ak_owner', null] })),
      get_lifecycle: jest.fn(async () => ({
        decodedResult: [null, 0n, false, false],
      })),
      get_import_source: jest.fn(async () => ({ decodedResult: [null, null] })),
    };
    const reader = new SocialGraphReader(node as any, identity);
    (reader as any).contract = Promise.resolve(contract);
    return { node, contract, reader };
  };

  it('reuses reads at the same tip, returns copies and reads again at the next microblock', async () => {
    const { node, contract, reader } = setup();
    const first = await reader.policy('top');
    first.config.max_following = 'changed by a caller';
    expect(await reader.policy('top')).toMatchObject({
      block_hash: 'mh_one',
      config_version: '1',
      config: { max_following: '10' },
    });
    expect(node.getTopHeader).toHaveBeenCalledTimes(2);
    for (const read of Object.values(contract))
      expect(read).toHaveBeenCalledTimes(1);
    // Same height on purpose: reads must follow the hash, not the height.
    node.getTopHeader.mockResolvedValue({ hash: 'mh_two', height: 100 });
    expect(await reader.policy('top')).toMatchObject({
      block_hash: 'mh_two',
      config_version: '2',
    });
    for (const read of Object.values(contract)) {
      expect(read).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenLastCalledWith({
        top: 'mh_two',
        callStatic: true,
      });
    }
  });

  it('shares one read between simultaneous requests', async () => {
    const { contract, reader } = setup();
    const [a, b] = await Promise.all([
      reader.policy('top'),
      reader.policy('top'),
    ]);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    for (const read of Object.values(contract))
      expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not keep a failed read', async () => {
    const { contract, reader } = setup();
    contract.get_owner.mockRejectedValueOnce(new Error('node unavailable'));
    await expect(reader.policy('top')).rejects.toThrow('node unavailable');
    expect(await reader.policy('top')).toMatchObject({ owner: 'ak_owner' });
    expect(contract.get_owner).toHaveBeenCalledTimes(2);
  });

  it('keeps the current tip read when an older tip read fails late', async () => {
    const { node, contract, reader } = setup();
    let failOld!: (error: Error) => void;
    contract.get_owner.mockImplementationOnce(
      () => new Promise<never>((_, reject) => (failOld = reject)),
    );
    node.getTopHeader
      .mockResolvedValueOnce({ hash: 'mh_one', height: 100 })
      .mockResolvedValue({ hash: 'mh_two', height: 100 });
    const old = reader.policy('top');
    const current = await reader.policy('top');
    failOld(new Error('node unavailable'));
    await expect(old).rejects.toThrow('node unavailable');
    expect(await reader.policy('top')).toEqual(current);
    expect(contract.get_owner).toHaveBeenCalledTimes(2);
  });
});

describe('Social graph event namespace', () => {
  it('filters foreign logs, preserves block cleanup order and does not turn imports into follows', async () => {
    const reader = new SocialGraphReader({} as any, identity);
    (reader as any).contract = Promise.resolve({
      $decodeEvents: ([log]) => [{ name: log.name, args: log.args }],
    });
    const decoded = await reader.decodeLogs([
      { address: 'ct_foreign', name: 'Followed', args: ['ak_a', 'ak_b'] },
      {
        address: identity.contract,
        name: 'Unfollowed',
        args: ['ak_a', 'ak_b'],
      },
      {
        address: identity.contract,
        name: 'Unfollowed',
        args: ['ak_b', 'ak_a'],
      },
      { address: identity.contract, name: 'Blocked', args: ['ak_a', 'ak_b'] },
      {
        address: identity.contract,
        name: 'LowBalanceRemoved',
        args: ['ak_a', 'ak_b'],
      },
      { address: identity.contract, name: 'ImportProgress', args: [100n, 90n] },
      { address: identity.contract, name: 'Followed', args: ['ak_c', 'ak_d'] },
    ]);
    expect(decoded.map((e) => e.index)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(decoded.flatMap((e) => e.changes)).toEqual([
      { from: 'ak_a', to: 'ak_b', kind: 'follow', present: false },
      { from: 'ak_b', to: 'ak_a', kind: 'follow', present: false },
      { from: 'ak_a', to: 'ak_b', kind: 'block', present: true },
      { from: 'ak_c', to: 'ak_d', kind: 'follow', present: true },
    ]);
    expect(
      decoded.filter((e) => e.followAccount).map((e) => e.followAccount),
    ).toEqual(['ak_c']);
  });
  it('does not swallow decoder failures on the reviewed contract', async () => {
    const reader = new SocialGraphReader({} as any, identity);
    (reader as any).contract = Promise.resolve({
      $decodeEvents: () => {
        throw new Error('missing definition');
      },
    });
    await expect(
      reader.decodeLogs([{ address: identity.contract }]),
    ).rejects.toThrow('missing definition');
  });
});

describe('Social graph relationship snapshot', () => {
  it('validates a persisted microblock against its current canonical generation', async () => {
    const generation = jest
      .fn()
      .mockResolvedValue({ microBlocks: ['mh_one', 'mh_two'] });
    const reader = new SocialGraphReader(
      { getGenerationByHeight: generation } as any,
      identity,
    );
    await reader.assertCanonical('mh_one', '100');
    expect(generation).toHaveBeenCalledWith(100);
    generation.mockResolvedValue({ microBlocks: ['mh_fork'] });
    await expect(reader.assertCanonical('mh_one', '100')).rejects.toThrow(
      'Snapshot is no longer canonical',
    );
  });
  it.each(['mh_abc', 'kh_abc'])(
    'pins relationship and lifecycle to chain tip %s, including mined microblocks',
    async (tip) => {
      const relation = jest.fn().mockResolvedValue({
        decodedResult: {
          a_follows_b: true,
          b_follows_a: false,
          a_blocked_b: false,
          b_blocked_a: false,
        },
      });
      const lifecycle = jest
        .fn()
        .mockResolvedValue({ decodedResult: [null, 0n, false, true] });
      const reader = new SocialGraphReader(
        { getTopHeader: async () => ({ hash: tip, height: 100 }) } as any,
        identity,
      );
      (reader as any).contract = Promise.resolve({
        get_relationship: relation,
        get_lifecycle: lifecycle,
      });
      const result = await reader.relationship('ak_a', 'ak_b');
      expect(result).toMatchObject({
        block_hash: tip,
        height: '100',
        importing: true,
        advisory: true,
        a_follows_b: true,
      });
      expect(relation).toHaveBeenCalledWith('ak_a', 'ak_b', {
        top: tip,
        callStatic: true,
      });
      expect(lifecycle).toHaveBeenCalledWith({ top: tip, callStatic: true });
      await expect(reader.relationship('bad', 'ak_b')).rejects.toThrow(
        'Invalid',
      );
    },
  );
});
