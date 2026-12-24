import { once } from 'events';
import { AddressInfo } from 'net';
import { setTimeout as realDelay } from 'timers/promises';
import { Logger } from '@nestjs/common';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ACTIVE_NETWORK,
  WEB_SOCKET_RECONNECT_TIMEOUT as HEARTBEAT_MS,
} from '@/configs';
import { WebSocketService } from './websocket.service';

const until = async (condition: () => boolean, timeoutMs = 1500) => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${condition}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** A middleware on a loopback socket; pings go unanswered unless told to. */
async function startMiddleware() {
  const server = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    autoPong: false,
  });
  await once(server, 'listening');
  const connections: { socket: WebSocket; received: any[]; pings: number }[] =
    [];
  const middleware = {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connections,
    answersPings: false,
    get latest() {
      return connections[connections.length - 1];
    },
    push: (message: unknown) =>
      middleware.latest.socket.send(
        typeof message === 'string' ? message : JSON.stringify(message),
      ),
    close: () => {
      server.clients.forEach((client) => client.terminate());
      server.close();
    },
  };
  server.on('connection', (socket) => {
    const connection = { socket, received: [] as any[], pings: 0 };
    connections.push(connection);
    socket.on('message', (data) =>
      connection.received.push(JSON.parse(data.toString())),
    );
    socket.on('ping', (data) => {
      connection.pings += 1;
      if (middleware.answersPings) socket.pong(data);
    });
  });
  return middleware;
}

const subscribe = (payload: string, source = 'mdw') => ({
  op: 'Subscribe',
  payload,
  source,
});
const unsubscribe = (payload: string, source = 'mdw') => ({
  ...subscribe(payload, source),
  op: 'Unsubscribe',
});

describe('WebSocketService', () => {
  let middleware: Awaited<ReturnType<typeof startMiddleware>>;
  let service: WebSocketService;

  const connected = () => until(() => service.isConnected());
  /** Resolves once everything the middleware sent before it was handled. */
  const delivered = async () => {
    const marker = jest.fn();
    const stop = service.subscribeForChannel(
      { op: 'Subscribe', payload: 'Object', source: 'mdw' } as any,
      marker,
    );
    middleware.push({ subscription: 'Object', source: 'mdw', payload: {} });
    await until(() => marker.mock.calls.length > 0);
    stop();
  };

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    middleware = await startMiddleware();
    jest.replaceProperty(ACTIVE_NETWORK, 'websocketUrl', middleware.url);
    // Only the service's own delays are faked; the sockets run in real time.
    jest.useFakeTimers({
      doNotFake: ['Date', 'nextTick', 'setImmediate', 'queueMicrotask'],
    });
    service = new WebSocketService();
  });

  afterEach(() => {
    service.onModuleDestroy();
    middleware.close();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('reports connected only while the socket is open', async () => {
    expect(service.isConnected()).toBe(false);
    await connected();

    middleware.latest.socket.terminate();

    await until(() => !service.isConnected());
  });

  describe('subscriptions', () => {
    it('sends one made before the connection opened as soon as it opens', async () => {
      service.subscribeForTransactionsUpdates(jest.fn());

      await until(() => middleware.latest?.received.length === 1);

      expect(middleware.latest.received).toEqual([subscribe('Transactions')]);
    });

    it('shares one between consumers until the last one leaves', async () => {
      await connected();
      const stopFirst = service.subscribeForKeyBlocksUpdates(jest.fn());
      const stopSecond = service.subscribeForKeyBlocksUpdates(jest.fn());
      stopFirst();
      stopFirst();
      // Messages arrive in order, so this one fences off the calls above.
      service.subscribeForMicroBlocksUpdates(jest.fn());
      stopSecond();
      stopSecond();
      service.subscribeForTransactionsUpdates(jest.fn());

      await until(() => middleware.latest.received.length >= 4);

      expect(middleware.latest.received).toEqual([
        subscribe('KeyBlocks'),
        subscribe('MicroBlocks'),
        unsubscribe('KeyBlocks'),
        subscribe('Transactions'),
      ]);
    });

    it('holds one per source, across reconnects', async () => {
      await connected();
      const both = [subscribe('MicroBlocks', 'node'), subscribe('MicroBlocks')];
      service.subscribeForMicroBlocksUpdates(jest.fn(), 'node');
      const stopMdw = service.subscribeForMicroBlocksUpdates(jest.fn());
      await until(() => middleware.latest.received.length >= 2);
      expect(middleware.latest.received).toEqual(both);

      middleware.latest.socket.terminate();
      await until(() => !service.isConnected());
      jest.advanceTimersByTime(0);
      await connected();
      await until(() => middleware.latest.received.length >= 2);
      expect(middleware.latest.received).toEqual(both);

      stopMdw();
      service.subscribeForTransactionsUpdates(jest.fn());
      await until(() => middleware.latest.received.length >= 4);
      expect(middleware.latest.received.slice(2)).toEqual([
        unsubscribe('MicroBlocks'),
        subscribe('Transactions'),
      ]);
    });

    it('restores the live ones on a new connection, then tells connection consumers', async () => {
      await connected();
      service.subscribeForKeyBlocksUpdates(jest.fn(), 'node');
      const stop = service.subscribeForTransactionsUpdates(jest.fn());
      stop();
      const onConnection = jest.fn();
      const goneConsumer = jest.fn();
      service.subscribeForConnection(onConnection);
      service.subscribeForConnection(goneConsumer)();

      middleware.latest.socket.terminate();
      await until(() => !service.isConnected());
      jest.advanceTimersByTime(0);
      await connected();
      await until(() => middleware.latest.received.length > 0);

      expect(middleware.connections).toHaveLength(2);
      expect(middleware.latest.received).toEqual([
        subscribe('KeyBlocks', 'node'),
      ]);
      expect(onConnection).toHaveBeenCalledTimes(1);
      expect(goneConsumer).not.toHaveBeenCalled();
    });
  });

  describe('messages', () => {
    beforeEach(connected);

    it('hands the camelCased payload to every consumer of that channel only', async () => {
      const first = jest.fn();
      const second = jest.fn();
      const blocks = jest.fn();
      service.subscribeForTransactionsUpdates(first);
      service.subscribeForTransactionsUpdates(second);
      service.subscribeForMicroBlocksUpdates(blocks);

      middleware.push({
        subscription: 'Transactions',
        source: 'mdw',
        payload: { block_height: 7, tx: { caller_id: 'ak_caller' } },
      });
      await delivered();

      const payload = { blockHeight: 7, tx: { callerId: 'ak_caller' } };
      expect(first.mock.calls).toEqual([[payload]]);
      expect(second.mock.calls).toEqual([[payload]]);
      expect(blocks).not.toHaveBeenCalled();
    });

    it('keeps node and middleware notifications apart', async () => {
      const node = jest.fn();
      const mdw = jest.fn();
      service.subscribeForMicroBlocksUpdates(node, 'node');
      service.subscribeForMicroBlocksUpdates(mdw);

      const block = (hash: string, source?: string) =>
        middleware.push({
          subscription: 'MicroBlocks',
          source,
          payload: { hash },
        });
      block('mh_node', 'node');
      block('mh_mdw', 'mdw');
      block('mh_unlabelled');
      await delivered();

      expect(node.mock.calls).toEqual([[{ hash: 'mh_node' }]]);
      expect(mdw.mock.calls).toEqual([
        [{ hash: 'mh_mdw' }],
        [{ hash: 'mh_unlabelled' }],
      ]);
    });

    it('stops at the unsubscribe call', async () => {
      const consumer = jest.fn();
      const stop = service.subscribeForKeyBlocksUpdates(consumer);
      stop();

      middleware.push({ subscription: 'KeyBlocks', payload: { height: 1 } });
      await delivered();

      expect(consumer).not.toHaveBeenCalled();
    });

    it.each([
      ['malformed JSON', 'not valid json {'],
      ['an unknown channel', { subscription: 'Nope', payload: { hash: 'x' } }],
      ['no payload', { subscription: 'KeyBlocks' }],
      ['a subscription list', ['KeyBlocks']],
    ])('skips a message with %s and handles the next one', async (_, bad) => {
      const consumer = jest.fn();
      service.subscribeForKeyBlocksUpdates(consumer);

      middleware.push(bad);
      middleware.push({ subscription: 'KeyBlocks', payload: { height: 2 } });
      await delivered();

      expect(consumer.mock.calls).toEqual([[{ height: 2 }]]);
    });
  });

  describe('keeping the connection alive', () => {
    beforeEach(connected);

    const heartbeat = async () => {
      const { latest } = middleware;
      const pings = latest.pings;
      jest.advanceTimersByTime(HEARTBEAT_MS);
      await until(() => latest.pings === pings + 1);
    };
    const drop = async () => {
      middleware.latest.socket.terminate();
      await until(() => !service.isConnected());
    };

    it('replaces a connection that stops answering pings', async () => {
      await heartbeat();

      jest.advanceTimersByTime(HEARTBEAT_MS);

      await until(() => middleware.connections.length === 2);
      await connected();
    });

    it('keeps a connection that answers them', async () => {
      middleware.answersPings = true;

      for (let beat = 0; beat < 3; beat++) {
        await heartbeat();
        await delivered();
      }

      expect(middleware.connections).toHaveLength(1);
      expect(service.isConnected()).toBe(true);
    });

    it('takes a pong that is not JSON as an answer', async () => {
      await heartbeat();
      middleware.latest.socket.pong('not valid json {');
      await delivered();

      // Pings the same connection again instead of replacing it.
      await heartbeat();

      expect(middleware.connections).toHaveLength(1);
      expect(service.isConnected()).toBe(true);
    });

    it('does not take a pong without a ping id as an answer', async () => {
      await heartbeat();
      middleware.latest.socket.pong('{"payload":{}}');
      await delivered();

      jest.advanceTimersByTime(HEARTBEAT_MS);

      await until(() => middleware.connections.length === 2);
      await connected();
    });

    it('reconnects at once, then every 2 s until a pong proves the connection', async () => {
      await drop();
      jest.advanceTimersByTime(0);
      await until(() => middleware.connections.length === 2);
      await connected();

      // The middleware can accept a connection and still reject it.
      for (const attempts of [3, 4]) {
        await drop();
        jest.advanceTimersByTime(1999);
        await realDelay(30);
        expect(middleware.connections).toHaveLength(attempts - 1);
        jest.advanceTimersByTime(1);
        await until(() => middleware.connections.length === attempts);
        await connected();
      }

      middleware.answersPings = true;
      await heartbeat();
      await delivered();
      await drop();
      jest.advanceTimersByTime(0);
      await until(() => middleware.connections.length === 5);
    });

    it('retries a connection consumer that failed', async () => {
      const consumer = jest.fn().mockImplementationOnce(() => {
        throw new Error('setup failed');
      });
      service.subscribeForConnection(consumer);
      await drop();
      jest.advanceTimersByTime(0);
      await until(() => consumer.mock.calls.length === 1);

      jest.advanceTimersByTime(HEARTBEAT_MS);

      expect(consumer).toHaveBeenCalledTimes(2);
    });

    it('does not report connected when that retry finds the socket closed', async () => {
      const consumer = jest.fn(() => {
        throw new Error('setup failed');
      });
      service.subscribeForConnection(consumer);
      await drop();
      jest.advanceTimersByTime(0);
      await until(() => consumer.mock.calls.length === 1);
      service.onModuleDestroy();

      jest.advanceTimersByTime(HEARTBEAT_MS);

      expect(service.isConnected()).toBe(false);
      expect(consumer).toHaveBeenCalledTimes(1);
    });

    it('drops a pending reconnect on shutdown', async () => {
      await drop();

      service.onModuleDestroy();
      jest.advanceTimersByTime(HEARTBEAT_MS);
      await realDelay(30);

      expect(middleware.connections).toHaveLength(1);
    });

    it('unsubscribes and stays away after shutdown', async () => {
      service.subscribeForKeyBlocksUpdates(jest.fn());
      const { socket, received } = middleware.latest;

      service.onModuleDestroy();
      await until(() => socket.readyState === WebSocket.CLOSED);
      jest.advanceTimersByTime(3 * HEARTBEAT_MS);
      await realDelay(30);

      expect(received).toEqual([
        subscribe('KeyBlocks'),
        unsubscribe('KeyBlocks'),
      ]);
      expect(middleware.connections).toHaveLength(1);
      expect(service.isConnected()).toBe(false);
    });
  });
});
