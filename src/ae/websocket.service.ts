import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import camelcaseKeysDeep from 'camelcase-keys-deep';
import {
  ACTIVE_NETWORK,
  WEB_SOCKET_CHANNELS,
  WEB_SOCKET_RECONNECT_TIMEOUT,
  WEB_SOCKET_SOURCE,
  WEB_SOCKET_SUBSCRIBE,
  WEB_SOCKET_UNSUBSCRIBE,
} from '@/configs';
import { v4 as genUuid } from 'uuid';
import { WebSocket } from 'ws';

import {
  IMiddlewareWebSocketSubscriptionMessage,
  ITopHeader,
  ITransaction,
  WebSocketChannelName,
  WebSocketSourceName,
} from '@/utils/types';
import { Cron } from '@nestjs/schedule';
import { CronExpression } from '@nestjs/schedule';

// Short and flat, not a growing backoff: live events sent while we are
// disconnected, such as incoming transfers, are lost.
const RECONNECT_DELAY_MS = 2000;

type PingI = {
  id: string;
  timestamp: number;
};

@Injectable()
export class WebSocketService implements OnModuleDestroy {
  private readonly logger = new Logger(WebSocketService.name);
  wsClient: WebSocket;
  subscribersQueue: IMiddlewareWebSocketSubscriptionMessage[] = [];
  isWsConnected = false;
  reconnectInterval: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectAtOnce = true;
  private readonly subscriptionRequests = new Map<
    string,
    IMiddlewareWebSocketSubscriptionMessage
  >();
  private readonly connectionSubscribers = new Set<() => void>();

  private readonly boundOpen = this.handleWebsocketOpen.bind(this);
  private readonly boundClose = this.handleWebsocketClose.bind(this);
  private readonly boundMessage = this.handleWebsocketMessage.bind(this);

  pings: PingI[] = [];

  subscribers: Record<
    WebSocketChannelName,
    Record<string, (payload: ITransaction | ITopHeader) => void>
  > = {
    [WEB_SOCKET_CHANNELS.Transactions]: {},
    [WEB_SOCKET_CHANNELS.MicroBlocks]: {},
    [WEB_SOCKET_CHANNELS.KeyBlocks]: {},
    [WEB_SOCKET_CHANNELS.Object]: {},
  };

  constructor() {
    this.connect(ACTIVE_NETWORK.websocketUrl);
    this.setupReconnectionCheck();
  }

  handleWebsocketOpen() {
    this.isWsConnected = true;
    try {
      this.subscribersQueue.forEach((message) => {
        this.wsClient.send(JSON.stringify(message));
      });
      this.connectionSubscribers.forEach((callback) => callback());
    } catch (error) {
      const timer = setTimeout(() => {
        // If the socket dropped meanwhile, the next open event does this.
        if (this.isWsConnected) this.handleWebsocketOpen();
      }, WEB_SOCKET_RECONNECT_TIMEOUT);
      timer.unref?.();
    }
  }

  private handleWebsocketClose() {
    this.isWsConnected = false;
    const delay = this.reconnectAtOnce ? 0 : RECONNECT_DELAY_MS;
    this.reconnectAtOnce = false;
    this.reconnectTimer = setTimeout(() => this.reconnect(), delay);
    this.reconnectTimer.unref?.();
  }

  isConnected(): boolean {
    return this.isWsConnected;
  }

  subscribeForConnection(callback: () => void): () => void {
    this.connectionSubscribers.add(callback);
    return () => {
      this.connectionSubscribers.delete(callback);
    };
  }

  private setupReconnectionCheck() {
    this.reconnectInterval = setInterval(() => {
      try {
        if (this.pings.length) {
          this.isWsConnected = false;
          this.reconnect();
          return;
        }

        // Handle missing or non-open websocket states explicitly to avoid
        // getting stuck in a warn-only loop without reconnecting.
        if (!this.wsClient) {
          this.logger.warn(
            'WebSocket client not initialized, forcing reconnect',
          );
          this.isWsConnected = false;
          this.reconnect();
          return;
        }

        if (this.wsClient.readyState === WebSocket.CONNECTING) {
          // Still connecting, skip ping for this cycle
          this.logger.debug('WebSocket connecting, skipping ping');
          return;
        }

        if (
          this.wsClient.readyState === WebSocket.CLOSING ||
          this.wsClient.readyState === WebSocket.CLOSED
        ) {
          this.logger.warn(
            `WebSocket not open (state=${this.wsClient.readyState}), forcing reconnect`,
          );
          this.isWsConnected = false;
          this.reconnect();
          return;
        }

        const pingData: PingI = {
          id: genUuid(),
          timestamp: Date.now(),
        };
        this.pings.push(pingData);
        this.wsClient.ping(
          JSON.stringify({
            op: 'Ping',
            payload: pingData,
          }),
        );
      } catch (error) {
        this.logger.error('Reconnection ping failed, forcing reconnect', error);
        this.isWsConnected = false;
        this.reconnect();
      }
    }, WEB_SOCKET_RECONNECT_TIMEOUT);
    this.reconnectInterval.unref?.();
  }

  private reconnect() {
    if (!this.isWsConnected) {
      this.connect(ACTIVE_NETWORK.websocketUrl);
    }
  }

  subscribeForChannel(
    message: IMiddlewareWebSocketSubscriptionMessage,
    callback: (payload: any) => void,
  ) {
    const request = {
      ...message,
      source: message.source ?? WEB_SOCKET_SOURCE.mdw,
    };
    const same = (other: IMiddlewareWebSocketSubscriptionMessage) =>
      other.payload === request.payload &&
      other.target === request.target &&
      other.source === request.source;
    const first = !this.subscribersQueue.some(same);
    if (first) this.subscribersQueue.push(request);
    const uuid = genUuid();
    this.subscribers[request.payload][uuid] = callback;
    this.subscriptionRequests.set(uuid, request);
    if (first && this.isWsConnected) {
      try {
        this.wsClient.send(JSON.stringify(request));
      } catch (error) {
        this.logger.error('subscribeForChannel->error::', error);
      }
    }
    return () => {
      if (!this.subscriptionRequests.delete(uuid)) return;
      delete this.subscribers[request.payload][uuid];
      if (![...this.subscriptionRequests.values()].some(same)) {
        this.subscribersQueue = this.subscribersQueue.filter(
          (other) => !same(other),
        );
        if (this.wsClient?.readyState === WebSocket.OPEN) {
          this.wsClient.send(
            JSON.stringify({ ...request, op: WEB_SOCKET_UNSUBSCRIBE }),
          );
        }
      }
    };
  }

  subscribeForTransactionsUpdates(
    callback: (payload: ITransaction) => void,
    source: WebSocketSourceName = WEB_SOCKET_SOURCE.mdw,
  ) {
    return this.subscribeForChannel(
      {
        op: WEB_SOCKET_SUBSCRIBE,
        payload: WEB_SOCKET_CHANNELS.Transactions,
        source,
      },
      callback,
    );
  }

  subscribeForMicroBlocksUpdates(
    callback: (payload: ITopHeader) => void,
    source: WebSocketSourceName = WEB_SOCKET_SOURCE.mdw,
  ) {
    return this.subscribeForChannel(
      {
        op: WEB_SOCKET_SUBSCRIBE,
        payload: WEB_SOCKET_CHANNELS.MicroBlocks,
        source,
      },
      callback,
    );
  }

  subscribeForKeyBlocksUpdates(
    callback: (payload: ITopHeader) => void,
    source: WebSocketSourceName = WEB_SOCKET_SOURCE.mdw,
  ) {
    return this.subscribeForChannel(
      {
        op: WEB_SOCKET_SUBSCRIBE,
        payload: WEB_SOCKET_CHANNELS.KeyBlocks,
        source,
      },
      callback,
    );
  }

  private handleWebsocketMessage(message) {
    if (!message) {
      return;
    }
    // console.log('handleWebsocketMessage::', JSON.parse(message));
    try {
      const data: any = camelcaseKeysDeep(JSON.parse(message));

      if (!data.payload) {
        return;
      }

      const subscribers =
        this.subscribers[data.subscription as WebSocketChannelName];
      if (!subscribers) {
        this.logger.warn(
          `Ignoring websocket message for unknown subscription: ${data.subscription}`,
        );
        return;
      }

      // Node hints arrive before middleware-enriched transactions. Keep each
      // consumer on its selected source, including after reconnect.
      Object.entries(subscribers).forEach(([uuid, callback]) => {
        const request = this.subscriptionRequests.get(uuid);
        if (request?.source === (data.source ?? WEB_SOCKET_SOURCE.mdw))
          callback(data.payload);
      });
    } catch (error) {
      this.logger.error('handleWebsocketMessage->error::', error);
    }
  }

  disconnect() {
    this.isWsConnected = false;
    clearTimeout(this.reconnectTimer);
    try {
      if (this.wsClient?.readyState === WebSocket.OPEN) {
        this.subscribersQueue.forEach((message) => {
          this.wsClient.send(
            JSON.stringify({ ...message, op: WEB_SOCKET_UNSUBSCRIBE }),
          );
        });
      }
    } catch (error) {
      this.logger.debug('disconnect error (safe to ignore)', error);
    } finally {
      this.wsClient?.removeAllListeners();
      // Closing a socket mid-handshake emits 'error', fatal without a listener.
      this.wsClient?.on('error', () => undefined);
      this.wsClient?.close();
    }
  }

  connect(url: string) {
    if (this.wsClient) {
      this.disconnect();
    }

    this.wsClient = new WebSocket(url, {
      handshakeTimeout: WEB_SOCKET_RECONNECT_TIMEOUT,
    });
    this.wsClient.on('error', (err) => this.logger.error('ws error', err));
    this.wsClient.on('open', this.boundOpen);
    this.wsClient.on('close', this.boundClose);
    this.wsClient.on('message', this.boundMessage);
    this.wsClient.on('pong', (data: any) => {
      // The middleware rejects after 'open', so only a pong proves it kept us.
      this.reconnectAtOnce = true;
      try {
        const parsedData = JSON.parse(data.toString());
        const pingId = parsedData?.payload?.id;
        if (!pingId) {
          this.logger.warn('Ignoring websocket pong without ping id');
          return;
        }
        this.pings = this.pings.filter((ping) => ping.id !== pingId);
      } catch (error) {
        this.logger.warn('Failed to parse websocket pong payload', error);
        this.pings = [];
      }
    });
    this.pings = [];
  }

  onModuleDestroy() {
    clearInterval(this.reconnectInterval);
    this.disconnect();
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async forceReconnect() {
    this.logger.log('forceReconnect');
    if (this.isWsConnected) {
      this.disconnect();
      // Wait for 1 second to ensure complete disconnection
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      timer.unref?.();
    });
    this.connect(ACTIVE_NETWORK.websocketUrl);
  }
}
