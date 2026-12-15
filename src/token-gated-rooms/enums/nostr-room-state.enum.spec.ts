import {
  NostrRoomState,
  NOSTR_ROOM_STATES,
  NOSTR_ROOM_STATE_DEFAULT,
  NOSTR_ROOM_STATE_TRANSITIONS,
  isLegalNostrRoomStateTransition,
  removalNeedsNoPublish,
} from './nostr-room-state.enum';

describe('nostr-room-state transition table (plan §4.7)', () => {
  it('declares the canonical states with `none` as default', () => {
    expect([...NOSTR_ROOM_STATES]).toEqual([
      'none',
      'pending',
      'created',
      'failed',
      'deleted',
      'blocked',
    ]);
    expect(NOSTR_ROOM_STATE_DEFAULT).toBe('none');
  });

  it('encodes exactly the §4.7 adjacency', () => {
    expect(NOSTR_ROOM_STATE_TRANSITIONS).toEqual({
      none: ['pending', 'deleted'],
      pending: ['created', 'failed', 'deleted', 'blocked'],
      created: ['pending', 'deleted', 'blocked'],
      failed: ['pending', 'blocked'],
      deleted: [],
      blocked: [],
    });
  });

  describe('legal transitions', () => {
    const legal: Array<[NostrRoomState, NostrRoomState]> = [
      ['none', 'pending'],
      ['none', 'deleted'], // 9008 ACK for a legacy `none` + room_id room
      ['pending', 'created'], // relay ACK / "Group already exists"
      ['pending', 'failed'],
      ['failed', 'pending'], // retry, capped backoff
      ['created', 'deleted'],
      ['created', 'pending'],
      ['pending', 'deleted'],
      ['pending', 'blocked'],
      ['failed', 'blocked'],
      ['created', 'blocked'],
    ];
    it.each(legal)('allows %s → %s', (from, to) => {
      expect(isLegalNostrRoomStateTransition(from, to)).toBe(true);
    });
  });

  describe('illegal transitions', () => {
    const illegal: Array<[NostrRoomState, NostrRoomState]> = [
      ['created', 'failed'],
      ['none', 'created'], // must go through pending
      ['none', 'failed'],
      ['failed', 'created'],
      ['pending', 'none'],
      ['none', 'blocked'],
      ['deleted', 'blocked'],
    ];
    it.each(illegal)('rejects %s → %s', (from, to) => {
      expect(isLegalNostrRoomStateTransition(from, to)).toBe(false);
    });
  });

  it.each(['deleted', 'blocked'] as const)(
    'has no outgoing transition from `%s`',
    (from) => {
      expect([...NOSTR_ROOM_STATE_TRANSITIONS[from]]).toEqual([]);
      for (const to of NOSTR_ROOM_STATES) {
        expect(isLegalNostrRoomStateTransition(from, to)).toBe(false);
      }
    },
  );
});

describe('removalNeedsNoPublish', () => {
  const at = new Date();
  it.each([
    [
      {
        nostr_room_state: 'blocked',
        room_id: 'ct_x',
        nostr_room_created_at: at,
      },
      true,
    ],
    [
      {
        nostr_room_state: 'pending',
        room_id: null,
        nostr_room_created_at: null,
      },
      true,
    ],
    [{ nostr_room_state: 'failed', nostr_room_created_at: null }, true],
    [{ nostr_room_state: 'none', room_id: null }, true],
    [null, true],
    [
      { nostr_room_state: 'pending', room_id: null, nostr_room_created_at: at },
      false,
    ],
    [{ nostr_room_state: 'failed', nostr_room_created_at: at }, false],
    [{ nostr_room_state: 'created', nostr_room_created_at: null }, false],
    [{ nostr_room_state: 'none', room_id: 'ct_x' }, false],
  ] as Array<[Parameters<typeof removalNeedsNoPublish>[0], boolean]>)(
    '%o → %s',
    (token, expected) => {
      expect(removalNeedsNoPublish(token)).toBe(expected);
    },
  );
});
