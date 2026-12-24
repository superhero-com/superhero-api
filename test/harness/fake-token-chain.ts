import { ACTIVE_NETWORK } from '@/configs';

export interface FakeSale {
  sale: string;
  aex9: string;
  name: string;
  factory: string;
  collection: string;
  dao: string;
  creator: string;
  createdAt: number;
  createHash: string;
  owner: string;
  beneficiary: string;
  curve: string;
  /** Smallest units of the token. */
  supply: bigint;
  /** What one token costs and returns, in aettos. */
  price: bigint;
  sellReturn: bigint;
  holders: Record<string, bigint>;
  /** Fields of the create call to change, as in a reverted one. */
  createTx: Record<string, unknown>;
}

const reply = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status });

const MIDDLEWARE = new URL(ACTIVE_NETWORK.middlewareUrl);
const BASE_PATH = MIDDLEWARE.pathname.replace(/\/$/, '');

/**
 * A node and a middleware that know the same token sales. Install `initialize`
 * as `Contract.initialize` and `fetch` as the global `fetch`; the SDKs then run
 * for real on top of them.
 */
export function createFakeTokenChain(factory: string) {
  type Failure = { error: Error | 'hang'; times: number };
  const failures = new Map<string, Failure>();

  const chain = {
    sales: [] as FakeSale[],
    /** Contracts that are not sales, by the hash of the tx that deployed them. */
    otherContracts: {} as Record<string, string>,
    /** What the node returns for `getBalance`, in AE. */
    balances: {} as Record<string, string>,

    /** Whether the middleware has indexed the contracts, and their txs. */
    contractsIndexed: true,
    txsIndexed: true,
    /** Statuses of the next middleware answers; 0 is a good one, 'hang' none. */
    outages: [] as (number | 'hang')[],
    /** Holders as the middleware lists them, when it differs from the node. */
    listedHolders: null as Record<string, bigint> | null,
    holdersPerPage: 100,
    /** Changes a holders page before it is sent. */
    editPage: (page: any): any => page,
    /** Runs when the middleware is asked for holders. */
    onHoldersRead: async () => {},

    /** The node reads made, such as `load ct_sale` or `price ct_sale`. */
    reads: [] as string[],
    /** The middleware paths requested. */
    requests: [] as string[],

    addSale(sale: string, fields: Partial<FakeSale> = {}): FakeSale {
      const id = sale.replace(/^ct_/, '');
      const added: FakeSale = {
        sale,
        aex9: `ct_aex9_${id}`,
        name: id.toUpperCase(),
        factory,
        collection: 'WORDS',
        dao: `ct_dao_${id}`,
        creator: `ak_creator_${id}`,
        createdAt: 1_793_759_698_409,
        createHash: `th_create_${id}`,
        owner: `ak_owner_${id}`,
        beneficiary: `ak_dao_${id}`,
        curve: `ct_curve_${id}`,
        supply: 0n,
        price: 0n,
        sellReturn: 0n,
        holders: {},
        createTx: {},
        ...fields,
      };
      chain.sales.push(added);
      return added;
    },

    /** The call that created a sale, as `/v3/transactions` returns it. */
    createCall: (sale: FakeSale) => ({
      hash: sale.createHash,
      micro_time: sale.createdAt,
      tx: {
        type: 'ContractCallTx',
        contract_id: sale.factory,
        caller_id: sale.creator,
        function: 'create_community',
        return_type: 'ok',
        arguments: [{ value: sale.collection }, { value: sale.name }],
        return: { value: [{ value: sale.dao }, { value: sale.sale }] },
        ...sale.createTx,
      },
    }),

    /** Fails a node read, such as `price` or `load`, all or some times. */
    fail(read: string, error: Error | 'hang', times = Infinity) {
      failures.set(read, { error, times });
    },

    sdk: {
      getContext: () => ({}),
      getBalance: async (address: string) => chain.balances[address] ?? '0',
    },

    initialize: async ({ address }: { address: string }): Promise<any> => {
      await read('load', address);
      const sale = chain.sales.find(
        (known) => known.sale === address || known.aex9 === address,
      );
      if (!sale) {
        throw new Error(`v3/contracts/${address} error: Contract not found`);
      }
      const answer = (name: string, value: () => unknown) => async () => {
        await read(name, address);
        return { decodedResult: value() };
      };
      if (address === sale.sale) {
        return {
          $options: { address },
          sale_type: answer('sale_type', () => 'AFFILIATION_BONDING_CURVE'),
          token_contract: answer('token_contract', () => sale.aex9),
          get_state: answer('get_state', () => ({
            owner: sale.owner,
            beneficiary: sale.beneficiary,
            bonding_curve: sale.curve,
            token_contract: sale.aex9,
          })),
          price: answer('price', () => sale.price),
          sell_return: answer('sell_return', () => sale.sellReturn),
        };
      }
      return {
        $options: { address },
        meta_info: answer('meta_info', () => ({
          name: sale.name,
          symbol: sale.name,
          decimals: 18n,
        })),
        total_supply: answer('total_supply', () => sale.supply),
        balances: answer(
          'balances',
          () => new Map(Object.entries(sale.holders)),
        ),
      };
    },

    fetch: async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = new URL(String(input));
      if (url.origin !== MIDDLEWARE.origin) {
        chain.requests.push(url.href);
        return reply(404);
      }
      const path = url.pathname.slice(BASE_PATH.length);
      chain.requests.push(path + url.search);

      const outage = chain.outages.shift();
      if (outage === 'hang') {
        return new Promise((_, reject) =>
          init!.signal!.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          ),
        );
      }
      return outage ? reply(outage) : answerFor(path, url.searchParams);
    },
  };

  async function read(name: string, address: string) {
    chain.reads.push(`${name} ${address}`);
    const failure = failures.get(name);
    if (!failure || failure.times-- <= 0) return;
    if (failure.error === 'hang') await new Promise(() => undefined);
    throw failure.error;
  }

  async function answerFor(
    path: string,
    params: URLSearchParams,
  ): Promise<Response> {
    const id = path.split('/')[3];
    const route = id ? path.replace(id, ':id') : path;
    if (route === '/v2/contracts/:id' && chain.contractsIndexed) {
      const hash =
        chain.otherContracts[id] ??
        chain.sales.find(({ sale }) => sale === id)?.createHash;
      if (hash) return reply(200, { contract: id, source_tx_hash: hash });
    }
    if (route === '/v3/transactions') {
      const calls = chain.sales
        .filter((sale) => sale.factory === params.get('contract'))
        .reverse()
        .slice(0, Number(params.get('limit')));
      return reply(200, { data: calls.map(chain.createCall) });
    }
    if (route === '/v3/transactions/:id' && chain.txsIndexed) {
      const sale = chain.sales.find(({ createHash }) => createHash === id);
      if (sale) return reply(200, chain.createCall(sale));
      const [contract] =
        Object.entries(chain.otherContracts).find(([, tx]) => tx === id) ?? [];
      if (contract) {
        return reply(200, {
          hash: id,
          tx: {
            type: 'ContractCreateTx',
            contract_id: contract,
            return_type: 'ok',
          },
        });
      }
    }
    if (route === '/v3/aex9/:id/balances') {
      await chain.onHoldersRead();
      const holders = Object.entries(
        chain.listedHolders ??
          chain.sales.find(({ aex9 }) => aex9 === id)?.holders ??
          {},
      );
      const start = Number(params.get('cursor') ?? 0);
      const end = start + chain.holdersPerPage;
      return reply(
        200,
        chain.editPage({
          data: holders.slice(start, end).map(([account_id, amount]) => ({
            account_id,
            contract_id: id,
            amount: Number(amount),
          })),
          next: end < holders.length ? `${path}?cursor=${end}` : null,
        }),
      );
    }
    return reply(404, { error: 'not found' });
  }

  return chain;
}
