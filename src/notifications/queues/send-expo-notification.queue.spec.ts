import { RoomMembershipNotification } from '@/token-gated-rooms/notifications/room-membership.notification';
import { RoomMessageNotification } from '@/token-gated-rooms/notifications/room-message.notification';
import { SendExpoNotificationQueue } from './send-expo-notification.queue';
import { isExpoPushToken } from '../expo/expo-push.client';

describe('SendExpoNotificationQueue', () => {
  let expo: any;
  let deviceService: any;
  let redis: any;
  let dedup: any;
  let receiptQueue: any;
  let findToken: jest.Mock;
  let processor: SendExpoNotificationQueue;
  const config = { receiptDelayMs: 900_000 } as any;

  const content = { title: 'Payment received', body: 'You received 1 AE' };
  const DEDUP_KEY = 'incoming-transfer:tx1:ak_alice';
  const job = (
    tokens: string[],
    opts: { attemptsMade?: number; attempts?: number } = {},
  ) =>
    ({
      data: { tokens, content, dedupKey: DEDUP_KEY },
      attemptsMade: opts.attemptsMade ?? 0,
      opts: { attempts: opts.attempts ?? 5 },
    }) as any;

  beforeEach(() => {
    expo = {
      isExpoPushToken: (t: string) => isExpoPushToken(t),
      sendPushNotificationsAsync: jest.fn(),
    };
    deviceService = { pruneToken: jest.fn().mockResolvedValue(undefined) };
    redis = { setEx: jest.fn().mockResolvedValue(undefined) };
    dedup = { release: jest.fn().mockResolvedValue(undefined) };
    receiptQueue = { add: jest.fn().mockResolvedValue(undefined) };
    findToken = jest.fn();
    processor = new SendExpoNotificationQueue(
      expo,
      deviceService,
      redis,
      dedup,
      config,
      receiptQueue,
      { findOne: findToken } as any,
    );
  });

  it('sends to valid tokens, records tickets and schedules a receipt check', async () => {
    expo.sendPushNotificationsAsync.mockResolvedValue([
      { status: 'ok', id: 'r1' },
      { status: 'ok', id: 'r2' },
    ]);

    await processor.process(
      job(['ExponentPushToken[a]', 'ExponentPushToken[b]']),
    );

    expect(expo.sendPushNotificationsAsync).toHaveBeenCalledTimes(1);
    expect(findToken).not.toHaveBeenCalled();
    expect(redis.setEx).toHaveBeenCalledTimes(2);
    expect(receiptQueue.add).toHaveBeenCalledWith(
      { ticketIds: ['r1', 'r2'] },
      expect.objectContaining({ delay: 900_000 }),
    );
  });

  describe('room notifications already in the Expo queue', () => {
    const saleAddress = 'ct_sale';
    const message = new RoomMessageNotification({ saleAddress });
    const grant = new RoomMembershipNotification({
      saleAddress,
      change: 'added',
    });
    const revoke = new RoomMembershipNotification({
      saleAddress,
      change: 'removed',
    });

    const roomJob = (
      notification: RoomMessageNotification | RoomMembershipNotification,
    ) => {
      const queued = job(['ExponentPushToken[a]']);
      queued.data.content = notification.toExpo();
      return queued;
    };

    it.each(['blocked', 'pending', 'failed', 'deleted'])(
      'drops messages and grants before Expo delivery for %s rooms',
      async (state) => {
        findToken.mockResolvedValue({ nostr_room_state: state, room_id: null });
        await processor.process(roomJob(message));
        await processor.process(roomJob(grant));
        expect(findToken).toHaveBeenCalledTimes(2);
        expect(expo.sendPushNotificationsAsync).not.toHaveBeenCalled();
        expect(receiptQueue.add).not.toHaveBeenCalled();
      },
    );

    it('checks current confirmation again for each job', async () => {
      findToken
        .mockResolvedValueOnce({
          nostr_room_state: 'created',
          room_id: saleAddress,
        })
        .mockResolvedValueOnce({
          nostr_room_state: 'none',
          room_id: saleAddress,
        })
        .mockResolvedValueOnce(null);
      expo.sendPushNotificationsAsync.mockResolvedValue([]);
      await processor.process(roomJob(message));
      await processor.process(roomJob(grant));
      await processor.process(roomJob(message));
      expect(findToken).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { sale_address: saleAddress },
        }),
      );
      expect(expo.sendPushNotificationsAsync).toHaveBeenCalledTimes(2);
    });

    it('delivers revocations without a confirmation lookup', async () => {
      expo.sendPushNotificationsAsync.mockResolvedValue([]);
      await processor.process(roomJob(revoke));
      expect(findToken).not.toHaveBeenCalled();
      expect(expo.sendPushNotificationsAsync).toHaveBeenCalledTimes(1);
    });

    it('fails closed and lets Bull retry a transient confirmation read failure', async () => {
      findToken.mockRejectedValue(new Error('db'));
      await expect(processor.process(roomJob(message))).rejects.toThrow('db');
      expect(expo.sendPushNotificationsAsync).not.toHaveBeenCalled();
      expect(dedup.release).not.toHaveBeenCalled();
    });

    it('rejects a missing room id without running an unscoped query', async () => {
      const queued = roomJob(message);
      delete queued.data.content.data.saleAddress;
      await processor.process(queued);
      expect(findToken).not.toHaveBeenCalled();
      expect(expo.sendPushNotificationsAsync).not.toHaveBeenCalled();
    });
  });

  it('prunes tokens that Expo reports as DeviceNotRegistered', async () => {
    expo.sendPushNotificationsAsync.mockResolvedValue([
      {
        status: 'error',
        message: 'gone',
        details: { error: 'DeviceNotRegistered' },
      },
    ]);

    await processor.process(job(['ExponentPushToken[dead]']));

    expect(deviceService.pruneToken).toHaveBeenCalledWith(
      'ExponentPushToken[dead]',
    );
    expect(receiptQueue.add).not.toHaveBeenCalled();
  });

  it('drops syntactically invalid tokens before sending', async () => {
    await processor.process(job(['not-a-token']));
    expect(expo.sendPushNotificationsAsync).not.toHaveBeenCalled();
  });

  it('releases the dedup key when the send exhausts its retries (final attempt)', async () => {
    expo.sendPushNotificationsAsync.mockRejectedValue(new Error('expo 500'));
    await expect(
      processor.process(
        job(['ExponentPushToken[a]'], { attemptsMade: 4, attempts: 5 }),
      ),
    ).rejects.toThrow('expo 500');
    // Marker dropped so a later re-observation can re-deliver.
    expect(dedup.release).toHaveBeenCalledWith(DEDUP_KEY);
  });

  it('keeps the dedup key on a non-final attempt so Bull retries without double-sending', async () => {
    expo.sendPushNotificationsAsync.mockRejectedValue(new Error('expo 500'));
    await expect(
      processor.process(
        job(['ExponentPushToken[a]'], { attemptsMade: 0, attempts: 5 }),
      ),
    ).rejects.toThrow('expo 500');
    expect(dedup.release).not.toHaveBeenCalled();
  });
});
