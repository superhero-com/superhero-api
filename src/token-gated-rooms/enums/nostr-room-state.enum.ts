/**
 * `Token.nostr_room_state` machine (plan §4.7).
 *
 * States:
 *   - `none`    — no room requested yet (initial / default).
 *   - `pending` — `9007` create-group enqueued/published, awaiting relay ACK. A
 *                 `pending` row stale > 24h without an ACK is re-published (stays
 *                 `pending`).
 *   - `created` — relay ACKed the group exists (`has_nostr_room=true`).
 *   - `failed`  — publish failed; retried with capped backoff back to `pending`.
 *   - `deleted` — community deleted → `9008` delete-group. **Terminal**: groups_relay
 *                 blocks recreate of a `9008`-deleted id, so no transitions leave here.
 *   - `blocked` — the relay group can never be ours (see {@link NostrRoomBlockReason});
 *                 nothing is published for the room. Only ops moves it out.
 *
 * Legal transitions (see {@link NOSTR_ROOM_STATE_TRANSITIONS}):
 *   none    → pending
 *   none    → deleted            (`9008` ACK for a legacy `none` + `room_id` room)
 *   pending → created            (relay ACK, or `"Group already exists"` for our group)
 *   pending → failed             (publish error)
 *   pending → deleted            (community deleted before ACK)
 *   pending → blocked            (another key's group, or a 9008-burned id)
 *   failed  → pending            (retry, capped backoff)
 *   failed  → blocked            (as from pending)
 *   created → pending            (relay explicitly reports the group missing)
 *   created → deleted            (community deleted)
 *   created → blocked            (the re-create of a missing group met another key's)
 *   deleted → ∅                  (terminal)
 *   blocked → ∅                  (ops clears it by hand)
 *
 * Re-publish of a stale `pending` row (>24h, no ACK) is NOT a state change.
 *
 * Transition **enforcement** (only legal transitions allowed) is Task 09 — this file
 * is the schema/doc source of truth only and is exported for the unit tests.
 */
export type NostrRoomState =
  'none' | 'pending' | 'created' | 'failed' | 'deleted' | 'blocked';

/**
 * Why a `9007` left the room `blocked`: another key created the group, or a
 * `9008` burned the id.
 */
export type NostrRoomBlockReason = 'squatted' | 'burned';

/** All values of {@link NostrRoomState}, in canonical order (used by the migration enum). */
export const NOSTR_ROOM_STATES: readonly NostrRoomState[] = [
  'none',
  'pending',
  'created',
  'failed',
  'deleted',
  'blocked',
] as const;

/** Initial / default state for a freshly indexed token. */
export const NOSTR_ROOM_STATE_DEFAULT: NostrRoomState = 'none';

/**
 * Adjacency map of legal `nostr_room_state` transitions (plan §4.7).
 * `deleted` and `blocked` have no outgoing transitions.
 */
export const NOSTR_ROOM_STATE_TRANSITIONS: Readonly<
  Record<NostrRoomState, readonly NostrRoomState[]>
> = {
  none: ['pending', 'deleted'],
  pending: ['created', 'failed', 'deleted', 'blocked'],
  created: ['pending', 'deleted', 'blocked'],
  failed: ['pending', 'blocked'],
  deleted: [],
  blocked: [],
} as const;

/**
 * Pure predicate: is `from → to` a legal transition? (No side effects, no DB.)
 * Enforcement lives in Task 09; this exists for the unit tests + later guards.
 */
export const isLegalNostrRoomStateTransition = (
  from: NostrRoomState,
  to: NostrRoomState,
): boolean => NOSTR_ROOM_STATE_TRANSITIONS[from]?.includes(to) ?? false;

export function isConfirmedRoom(
  token?: {
    nostr_room_state: NostrRoomState;
    room_id?: string | null;
  } | null,
): boolean {
  // Re-indexing can reset the state to its default while preserving room_id.
  return (
    token?.nostr_room_state === 'created' ||
    (token?.nostr_room_state === 'none' && !!token.room_id)
  );
}

/**
 * No `9001` is needed when the group is not ours or we never created one. A
 * room created before waits for its re-create, which sends the `9001`.
 */
export function removalNeedsNoPublish(
  token?: {
    nostr_room_state: NostrRoomState;
    room_id?: string | null;
    nostr_room_created_at?: Date | null;
  } | null,
): boolean {
  return (
    token?.nostr_room_state === 'blocked' ||
    (!isConfirmedRoom(token) && !token?.nostr_room_created_at)
  );
}
