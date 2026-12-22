import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';

describe('AeSdkService', () => {
  const configuredNetwork = process.env.AE_NETWORK_ID;
  let server: Server;
  let origin: string;
  let requests: string[];

  beforeEach(async () => {
    requests = [];
    server = createServer((request, response) => {
      requests.push(request.url);
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify(
          request.url.endsWith('/status')
            ? { node_version: '7.3.0' }
            : { height: 7 },
        ),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    if (configuredNetwork === undefined) delete process.env.AE_NETWORK_ID;
    else process.env.AE_NETWORK_ID = configuredNetwork;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  // The network is read from the environment when the config module loads.
  const load = async (networkId: string) => {
    process.env.AE_NETWORK_ID = networkId;
    let configs: typeof import('../configs');
    let AeSdkService: typeof import('./ae-sdk.service').AeSdkService;
    await jest.isolateModulesAsync(async () => {
      configs = await import('../configs');
      ({ AeSdkService } = await import('./ae-sdk.service'));
    });
    return { configs, AeSdkService };
  };

  it.each([
    ['ae_mainnet', 'Mainnet'],
    ['ae_uat', 'Testnet'],
  ])('reads the chain through the %s node', async (networkId, name) => {
    const { AeSdkService, configs } = await load(networkId);
    for (const node of configs.nodes) {
      Object.assign(node.instance, { $host: `${origin}/${node.name}` });
    }

    const { sdk } = new AeSdkService();

    await expect(sdk.getHeight()).resolves.toBe(7);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((url) => url.startsWith(`/${name}/`))).toBe(true);
  });
});
