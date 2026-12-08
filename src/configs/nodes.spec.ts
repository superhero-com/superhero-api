import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { nodes } from './nodes';

describe('Shared nodes', () => {
  const top = { hash: 'mh_top', height: 7 };
  let server: Server;
  let url: string;
  let reads: number;

  // Like the public nodes, gzips for clients that accept it. Cuts off the first read.
  beforeEach(async () => {
    reads = 0;
    server = createServer((request, response) => {
      const status = request.url?.startsWith('/v3/status');
      const gzip = /gzip/.test(`${request.headers['accept-encoding']}`);
      const json = JSON.stringify(status ? { node_version: '7.3.0' } : top);
      const body = gzip ? gzipSync(json) : Buffer.from(json);
      response.setHeader('content-type', 'application/json');
      if (gzip) response.setHeader('content-encoding', 'gzip');
      if (status || ++reads > 1) {
        response.end(body);
        return;
      }
      response.write(body.subarray(0, 12));
      setTimeout(() => response.destroy(), 20);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it.each(nodes)(
    '$name retries a reply cut off midway instead of hanging',
    async ({ instance }) => {
      Object.assign(instance, { $host: url });
      await expect(instance.getTopHeader()).resolves.toMatchObject(top);
      expect(reads).toBe(2);
    },
  );
});
