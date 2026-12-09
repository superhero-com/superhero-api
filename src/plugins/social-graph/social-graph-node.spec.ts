import { createServer, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { Node } from '@aeternity/aepp-sdk';
import { createSocialGraphNode } from './social-graph-node';
import { SocialGraphWorkerService } from './social-graph-worker.service';
import { SocialGraphService } from './social-graph.service';

describe('Social graph node deadline', () => {
  const top = { hash: 'mh_top', height: 7 };
  let server: Server;
  let url: string;
  let hang: ((response: ServerResponse, gzip: boolean) => void) | undefined;
  let reads: number;

  beforeEach(async () => {
    hang = undefined;
    reads = 0;
    server = createServer((request, response) => {
      const status = request.url?.startsWith('/v3/status');
      if (!status) reads++;
      if (!status && hang) {
        const once = hang;
        hang = undefined;
        once(response, /gzip/.test(`${request.headers['accept-encoding']}`));
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify(
          status
            ? { node_version: '7.3.0', network_id: 'ae_dev' }
            : { ...top, bytecode: 'cb_other' },
        ),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('ends a request that never answers, so the same read works again', async () => {
    const node = createSocialGraphNode(url, 500);
    hang = () => undefined;
    await expect(node.getTopHeader()).rejects.toThrow('aborted');
    expect(reads).toBe(1);
    await expect(node.getTopHeader()).resolves.toMatchObject(top);
  });

  // The public nodes gzip larger replies for clients that accept it.
  const startBody = (response: ServerResponse, gzip: boolean) => {
    const body = Buffer.from(JSON.stringify(top));
    response.setHeader('content-type', 'application/json');
    if (gzip) response.setHeader('content-encoding', 'gzip');
    response.write((gzip ? gzipSync(body) : body).subarray(0, 12));
  };

  it.each([
    ['stalls', startBody],
    [
      'is cut off',
      (response: ServerResponse, gzip: boolean) => {
        startBody(response, gzip);
        setTimeout(() => response.destroy(), 20);
      },
    ],
  ])('lets the SDK retry a compressible body that %s', async (_, reply) => {
    hang = reply;
    await expect(
      createSocialGraphNode(url, 500).getTopHeader(),
    ).resolves.toMatchObject(top);
    expect(reads).toBe(2);
  });

  it('keeps the SDK retry for error responses', async () => {
    hang = (response) => {
      response.statusCode = 502;
      response.end();
    };
    await expect(
      createSocialGraphNode(url).getTopHeader(),
    ).resolves.toMatchObject(top);
    expect(reads).toBe(2);
  });

  it('bounds the reads of the graph service', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(500));
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SOCIAL_GRAPH_CONTRACT_ADDRESS: 'ct_abc',
      SOCIAL_GRAPH_NETWORK_ID: 'ae_dev',
    });
    const shared = new Node(url);
    const graph = new SocialGraphService(
      { sdk: { getContext: () => ({ onNode: shared }) } } as any,
      {} as any,
    );
    hang = () => undefined;
    await expect(graph.getReader().verifyIdentity()).rejects.toThrow('aborted');
    // The next read is answered: it gets as far as checking the bytecode.
    await expect(graph.getReader().verifyIdentity()).rejects.toThrow(
      'Unreviewed social graph bytecode',
    );
  });

  it('recovers on the next worker pass', async () => {
    const node = createSocialGraphNode(url, 500);
    const scope = { network: 'ae_dev', contract: 'ct_abc' };
    const release = jest.fn();
    const begin = jest.fn();
    const worker = new SocialGraphWorkerService(
      {
        createQueryRunner: () => ({
          connect: jest.fn(),
          query: async (sql: string) =>
            sql.includes('pg_try_advisory_lock') ? [{ locked: true }] : [],
          release,
        }),
      } as any,
      {
        isConfigured: () => true,
        getNode: () => node,
        getReader: () => ({
          identity: scope,
          verifyIdentity: () => node.getTopHeader(),
        }),
      } as any,
      { begin } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { changed: jest.fn() } as any,
    );
    jest.spyOn((worker as any).logger, 'error').mockImplementation();
    hang = () => undefined;
    await expect(worker.tick()).resolves.toBe('retry');
    expect(begin).not.toHaveBeenCalled();
    await expect(worker.tick()).resolves.toBe('progress');
    expect(begin).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(2);
  });
});
