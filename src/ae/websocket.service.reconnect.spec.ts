import { ACTIVE_NETWORK } from '@/configs';
import * as constants from '@/configs/constants';
import { once } from 'events';
import { AddressInfo, createServer, Server, Socket } from 'net';
import { WebSocket, WebSocketServer } from 'ws';
import { WebSocketService } from './websocket.service';

const waitFor = async (condition: () => boolean, timeoutMs = 1500) => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${condition}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

// Real sockets: the mocked ws in websocket.service.spec.ts can't show how
// open, close and error events interleave.
describe('WebSocketService reconnection', () => {
  let service: WebSocketService;

  const startService = (server: Server | WebSocketServer) => {
    const { port } = server.address() as AddressInfo;
    jest.replaceProperty(
      ACTIVE_NETWORK,
      'websocketUrl',
      `ws://127.0.0.1:${port}`,
    );
    service = new WebSocketService();
  };

  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
  });

  it('keeps its subscriptions on every connection that follows a rejected one', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(server, 'listening');
    const connections: { client: WebSocket; messages: string[] }[] = [];
    server.on('connection', (client) => {
      const messages: string[] = [];
      client.on('message', (message) => messages.push(message.toString()));
      // The middleware rejects by closing a connection it already accepted.
      if (connections.push({ client, messages }) === 1) client.close();
    });
    const subscribed = (index: number) =>
      !!connections[index]?.messages.some((message) =>
        message.includes('"op":"Subscribe","payload":"KeyBlocks"'),
      );

    try {
      startService(server);
      service.subscribeForKeyBlocksUpdates(jest.fn());
      await waitFor(() => subscribed(1));

      service.wsClient.ping(JSON.stringify({ payload: { id: 'proof' } }));
      await once(service.wsClient, 'pong');
      connections[1].client.close();

      await waitFor(() => subscribed(2));
      expect(service.isConnected()).toBe(true);
    } finally {
      service.onModuleDestroy();
      server.clients.forEach((client) => client.terminate());
      server.close();
    }
  });

  describe('while a connection attempt hangs', () => {
    let server: Server;
    let sockets: Socket[];

    beforeEach(async () => {
      sockets = [];
      server = createServer((socket) => {
        socket.on('error', () => undefined);
        sockets.push(socket);
      }).listen(0, '127.0.0.1');
      await once(server, 'listening');
      startService(server);
      await waitFor(() => sockets.length === 1);
    });

    afterEach(() => {
      sockets.forEach((socket) => socket.destroy());
      server.close();
    });

    it('gives up on it and tries again', async () => {
      service.onModuleDestroy();
      jest.replaceProperty(
        constants,
        'WEB_SOCKET_RECONNECT_TIMEOUT',
        100 as never,
      );
      startService(server);
      // The abandoned attempt above, the one that times out, and its retry.
      await waitFor(() => sockets.length === 3);
    });

    it('survives the midnight reconnect', async () => {
      await service.forceReconnect();
      await waitFor(() => sockets.length === 2);
      expect(service.wsClient.readyState).toBe(WebSocket.CONNECTING);
    });

    it('survives a shutdown', async () => {
      service.onModuleDestroy();
      await waitFor(() => service.wsClient.readyState === WebSocket.CLOSED);
    });
  });
});
