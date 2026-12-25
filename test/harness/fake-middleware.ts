import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';

/** A transaction as the middleware returns it. */
export interface MiddlewareTx {
  hash: string;
  block_height: number;
  micro_time: number;
  tx: { type: string; contract_id?: string; [key: string]: unknown };
  [key: string]: unknown;
}

/**
 * Serves transactions over a loopback socket the way the middleware does: by
 * height range or contract, in either direction, `pageSize` at a time.
 */
export async function startFakeMiddleware(chain: MiddlewareTx[], pageSize = 2) {
  const answer = (url: URL): unknown => {
    const [, , resource, id] = url.pathname.split('/');
    if (resource === 'key-blocks') return { data: [], next: null };
    if (resource === 'contracts') {
      const deployment = chain.find(
        ({ tx }) => tx.type === 'ContractCreateTx' && tx.contract_id === id,
      );
      return deployment && { source_tx_hash: deployment.hash };
    }
    if (resource !== 'transactions') return undefined;
    if (id) return chain.find(({ hash }) => hash === id);

    const query = url.searchParams;
    const [from, to] = (query.get('scope') ?? 'gen:0-Infinity')
      .slice('gen:'.length)
      .split('-')
      .map(Number);
    const contract = query.get('contract');
    const found = chain
      .filter(
        ({ block_height, tx }) =>
          block_height >= from &&
          block_height <= to &&
          (!contract ||
            (tx.type === 'ContractCallTx' && tx.contract_id === contract)),
      )
      .sort((a, b) => a.micro_time - b.micro_time);
    if (query.get('direction') !== 'forward') found.reverse();

    const start = Number(query.get('cursor') ?? 0);
    const end = start + pageSize;
    query.set('cursor', String(end));
    return {
      data: found.slice(start, end),
      next: end < found.length ? `/v3/transactions?${query}` : null,
    };
  };

  let isDown: (url: URL) => boolean = () => false;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://middleware');
    if (isDown(url)) {
      res.writeHead(503).end();
      return;
    }
    const body = answer(url);
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? { error: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Answers the requests that match with 503 from now on. */
    goDown: (when: typeof isDown) => {
      isDown = when;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
