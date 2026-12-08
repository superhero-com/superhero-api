import {
  ACTIVE_NETWORK,
  WEB_SOCKET_CHANNELS,
  WEB_SOCKET_RECONNECT_TIMEOUT,
  WEB_SOCKET_SUBSCRIBE,
  WEB_SOCKET_UNSUBSCRIBE,
} from '@/configs';
import {
  IMiddlewareWebSocketSubscriptionMessage,
  ITransaction,
} from '@/utils/types';
import { Test } from '@nestjs/testing';
import { v4 as genUuid } from 'uuid';
import { WebSocket } from 'ws';
import { WebSocketService } from './websocket.service';

jest.mock('ws', () => {
  const WebSocketMock = jest.fn().mockImplementation(() => ({
    send: jest.fn(),
    close: jest.fn(),
    on: jest.fn(),
    removeAllListeners: jest.fn(),
    ping: jest.fn(),
    readyState: 1, // Simulate an "open" WebSocket
  }));
  (WebSocketMock as any).OPEN = 1;
  (WebSocketMock as any).CONNECTING = 0;
  (WebSocketMock as any).CLOSING = 2;
  (WebSocketMock as any).CLOSED = 3;

  return { WebSocket: WebSocketMock };
});

describe('WebSocketService', () => {
  let service: WebSocketService;
  let mockWsClient;
  const eventListeners = {};

  beforeEach(async () => {
    mockWsClient = {
      send: jest.fn(),
      close: jest.fn(),
      ping: jest.fn(),
      removeAllListeners: jest.fn(),
      on: jest.fn((event, callback) => {
        eventListeners[event] = callback;
      }),
      readyState: 1, // Simulate an open WebSocket connection
    };

    (WebSocket as any).mockImplementation(() => mockWsClient);

    const module = await Test.createTestingModule({
      providers: [WebSocketService],
    }).compile();

    service = module.get<WebSocketService>(WebSocketService);
  });

  afterEach(() => {
    clearInterval(service.reconnectInterval);
    service.disconnect();
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
  it('notifies reconnect consumers once subscriptions are restored and supports teardown', async () => {
    const callback = jest.fn();
    const stop = service.subscribeForConnection(callback);
    await service.handleWebsocketOpen();
    await service.handleWebsocketOpen();
    expect(callback).toHaveBeenCalledTimes(2);
    stop();
    await service.handleWebsocketOpen();
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it('should initialize WebSocket connection on creation', () => {
    expect(WebSocket).toHaveBeenCalledWith(
      ACTIVE_NETWORK.websocketUrl,
      expect.anything(),
    );
    expect(mockWsClient.on).toHaveBeenCalledWith('open', expect.any(Function));
  });
  it('keeps node block notifications separate from middleware consumers before and after reconnect', async () => {
    const node = jest.fn(),
      mdw = jest.fn();
    const stopNode = service.subscribeForMicroBlocksUpdates(node, 'node');
    const stopMdw = service.subscribeForMicroBlocksUpdates(mdw);
    await service.handleWebsocketOpen();
    const nodeRequest = {
      op: 'Subscribe',
      payload: 'MicroBlocks',
      source: 'node',
    };
    const mdwRequest = {
      op: 'Subscribe',
      payload: 'MicroBlocks',
      source: 'mdw',
    };
    expect(mockWsClient.send).toHaveBeenCalledWith(JSON.stringify(nodeRequest));
    expect(mockWsClient.send).toHaveBeenCalledWith(JSON.stringify(mdwRequest));
    const dispatch = (source: string) =>
      (service as any).handleWebsocketMessage(
        JSON.stringify({
          source,
          subscription: 'MicroBlocks',
          payload: { hash: 'mh_new', height: 100 },
        }),
      );
    dispatch('node');
    expect(node).toHaveBeenCalledTimes(1);
    expect(mdw).not.toHaveBeenCalled();
    dispatch('mdw');
    expect(node).toHaveBeenCalledTimes(1);
    expect(mdw).toHaveBeenCalledTimes(1);
    mockWsClient.send.mockClear();
    await service.handleWebsocketOpen();
    expect(mockWsClient.send).toHaveBeenCalledWith(JSON.stringify(nodeRequest));
    expect(mockWsClient.send).toHaveBeenCalledWith(JSON.stringify(mdwRequest));
    stopNode();
    expect(service.subscribersQueue).toEqual([mdwRequest]);
    dispatch('node');
    dispatch('mdw');
    expect(node).toHaveBeenCalledTimes(1);
    expect(mdw).toHaveBeenCalledTimes(2);
    stopMdw();
    expect(service.subscribersQueue).toEqual([]);
  });
  it('preserves explicit sources when subscribing on an already-open socket and deduplicates subscriptions', () => {
    service.isWsConnected = true;
    const first = service.subscribeForKeyBlocksUpdates(jest.fn(), 'node');
    const second = service.subscribeForKeyBlocksUpdates(jest.fn(), 'node');
    expect(mockWsClient.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockWsClient.send.mock.calls[0][0])).toMatchObject({
      source: 'node',
      payload: 'KeyBlocks',
    });
    first();
    expect(mockWsClient.send).toHaveBeenCalledTimes(1);
    second();
    expect(JSON.parse(mockWsClient.send.mock.calls[1][0])).toMatchObject({
      source: 'node',
      op: 'Unsubscribe',
    });
    second();
    expect(mockWsClient.send).toHaveBeenCalledTimes(2);
  });

  it('should handle WebSocket open event and send queued subscriptions', async () => {
    service.isWsConnected = false;
    service.subscribersQueue.push({
      op: 'Subscribe',
      payload: 'test',
    } as IMiddlewareWebSocketSubscriptionMessage);

    await service.handleWebsocketOpen();

    expect(service.isWsConnected).toBe(true);
    expect(mockWsClient.send).toHaveBeenCalledWith(
      JSON.stringify({ op: 'Subscribe', payload: 'test' }),
    );
  });

  describe('after the connection closes', () => {
    let reconnecting: WebSocketService;

    const emit = (event: string, data?: string) => eventListeners[event](data);

    beforeEach(() => {
      jest.useFakeTimers();
      reconnecting = new WebSocketService();
      (WebSocket as any).mockClear();
    });

    afterEach(() => {
      reconnecting.onModuleDestroy();
      jest.useRealTimers();
    });

    it('reconnects at once, then every 2 s until a pong proves the connection', () => {
      emit('close');
      expect(reconnecting.isConnected()).toBe(false);
      jest.advanceTimersByTime(0);
      expect(WebSocket).toHaveBeenCalledTimes(1);

      for (const attempts of [2, 3]) {
        // A rejected connection still opens first.
        emit('open');
        emit('close');
        jest.advanceTimersByTime(1999);
        expect(WebSocket).toHaveBeenCalledTimes(attempts - 1);
        jest.advanceTimersByTime(1);
        expect(WebSocket).toHaveBeenCalledTimes(attempts);
      }

      emit('pong', JSON.stringify({ payload: { id: genUuid() } }));
      emit('close');
      jest.advanceTimersByTime(0);
      expect(WebSocket).toHaveBeenCalledTimes(4);
    });

    it('does not reconnect after shutdown', () => {
      emit('close');
      reconnecting.onModuleDestroy();
      jest.advanceTimersByTime(60_000);
      expect(WebSocket).not.toHaveBeenCalled();
    });

    it('does not report connected when a failed setup is retried on a closed socket', () => {
      reconnecting.subscribeForConnection(() => {
        throw new Error('setup failed');
      });
      emit('open');
      reconnecting.disconnect();
      jest.advanceTimersByTime(WEB_SOCKET_RECONNECT_TIMEOUT);
      expect(reconnecting.isConnected()).toBe(false);
    });
  });

  it('should subscribe to a channel and return an unsubscribe function', () => {
    const callback = jest.fn();
    const message = {
      op: WEB_SOCKET_SUBSCRIBE,
      payload: WEB_SOCKET_CHANNELS.Transactions,
    } as IMiddlewareWebSocketSubscriptionMessage;

    const unsubscribe = service.subscribeForChannel(message, callback);

    expect(service.subscribers[message.payload]).toBeDefined();
    expect(Object.keys(service.subscribers[message.payload]).length).toBe(1);

    unsubscribe();
    expect(Object.keys(service.subscribers[message.payload]).length).toBe(0);
  });

  it('should unsubscribe when no more subscribers exist', () => {
    const message = {
      op: WEB_SOCKET_SUBSCRIBE,
      payload: WEB_SOCKET_CHANNELS.Transactions,
      source: 'mdw',
    } as IMiddlewareWebSocketSubscriptionMessage;

    const unsubscribe = service.subscribeForChannel(message, jest.fn());
    unsubscribe();

    expect(mockWsClient.send).toHaveBeenCalledWith(
      JSON.stringify({
        ...message,
        op: WEB_SOCKET_UNSUBSCRIBE,
        source: 'mdw',
      }),
    );
  });

  it('should handle WebSocket messages and notify subscribers', () => {
    const callback = jest.fn();
    const message = {
      op: WEB_SOCKET_SUBSCRIBE,
      payload: WEB_SOCKET_CHANNELS.Transactions,
    } as IMiddlewareWebSocketSubscriptionMessage;

    service.subscribeForChannel(message, callback);

    const payloadData: ITransaction = { hash: 'testHash' } as any;
    const wsMessage = JSON.stringify({
      subscription: message.payload,
      payload: payloadData,
    });

    (service as any).handleWebsocketMessage(wsMessage);

    expect(callback).toHaveBeenCalledWith(payloadData);
  });

  it('should handle PONG messages and remove processed pings', () => {
    const pingId = genUuid();
    service.pings.push({ id: pingId, timestamp: Date.now() });

    const pongMessage = JSON.stringify({ payload: { id: pingId } });

    // Retrieve the registered `pong` event callback
    const pongCallback = mockWsClient.on.mock.calls.find(
      ([event]) => event === 'pong',
    )?.[1];
    if (pongCallback) {
      pongCallback(pongMessage);
    }

    expect(service.pings.length).toBe(0);
  });

  it('should ignore messages for unknown subscriptions without crashing', () => {
    const wsMessage = JSON.stringify({
      subscription: 'NonExistentChannel',
      payload: { data: 'test' },
    });

    expect(() => {
      (service as any).handleWebsocketMessage(wsMessage);
    }).not.toThrow();
  });

  it('should not call subscribers when subscription channel is unknown', () => {
    const callback = jest.fn();
    const message = {
      op: WEB_SOCKET_SUBSCRIBE,
      payload: WEB_SOCKET_CHANNELS.Transactions,
    } as IMiddlewareWebSocketSubscriptionMessage;
    service.subscribeForChannel(message, callback);

    const wsMessage = JSON.stringify({
      subscription: 'CompletelyDifferentChannel',
      payload: { hash: 'shouldNotReach' },
    });

    (service as any).handleWebsocketMessage(wsMessage);

    expect(callback).not.toHaveBeenCalled();
  });

  it('should handle PONG with missing payload.id gracefully', () => {
    service.pings.push({ id: genUuid(), timestamp: Date.now() });

    const pongCallback = mockWsClient.on.mock.calls.find(
      ([event]) => event === 'pong',
    )?.[1];

    // pong with no id in payload
    const pongNoId = JSON.stringify({ payload: {} });
    expect(() => pongCallback?.(pongNoId)).not.toThrow();
    expect(service.pings.length).toBe(1);
  });

  it('should handle malformed PONG JSON without crashing', () => {
    service.pings.push({ id: genUuid(), timestamp: Date.now() });

    const pongCallback = mockWsClient.on.mock.calls.find(
      ([event]) => event === 'pong',
    )?.[1];

    expect(() => pongCallback?.('not valid json {')).not.toThrow();
    // pings are cleared on parse failure as a safety measure
    expect(service.pings.length).toBe(0);
  });
});
