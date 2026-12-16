# Token room ownership rollout

Use this procedure once per deployment that could have published token rooms
before creator verification. A previous successful create acknowledgment alone
cannot establish who registered a group. The census only reads data.

## 1. Check deployment history

Check the relay and network used by this database. Include earlier bot keys and
any historical deployments sharing the same relay. Count possible prior
confirmations, including tokens reset to `none` that retained their room ID.
Include deleted communities with confirmed tokens because a queued deletion
could still target the relay group.

```sql
SELECT t.nostr_room_state, count(*) AS rooms
FROM token t
WHERE t.nostr_room_state <> 'deleted'
  AND (t.nostr_room_state = 'created' OR t.room_id IS NOT NULL OR t.has_nostr_room)
GROUP BY t.nostr_room_state;
```

If this environment never published and has no such rows, there is nothing to
repair, but the relay may already hold groups that other keys created for our
IDs. Follow [First enable](#first-enable) instead of steps 2–4. Leave
relay-disabled deployments disabled.

## 2. Freeze application activity

Stop all API replicas and background consumers using this database and Redis
namespace, including the room subscriber, publish workers and push workers.
Disable automatic restarts. Wait for active jobs to finish. Keep the relay
available for authenticated reads. Pausing Bull alone is insufficient because
the publish processor resumes paused queues on boot. Keep `TG_RELAY_URL` and
`TG_BOT_NSEC` unset on any maintenance instance. Those settings alone do
not drain or stop deliveries already queued for Expo.

Record the deployment revision, relay URL, database, timestamp and previous
public keys. Save a database snapshot, including `token`, `room_membership`
and `room_membership_event`. Apply the release migrations with the application
stopped, including `TgrTokenRoomBlocked1718900000050` and
`TgrRequeueUnconfirmedRooms1718900000051`.

## 3. Run the audit

In a separate shell with a read-only database role, supply `DB_HOST`, `DB_PORT`,
`DB_USER`, `DB_PASSWORD`, `DB_DATABASE`, `TG_RELAY_URL` and `TG_BOT_NSEC`
through the deployment secret manager. The audit requires the current admin
public key advertised by NIP-11 and authenticates via NIP-42. Keep the secret
key out of shell history and artifacts. Set `AUDIT_DIR` to a fresh protected
directory outside the checkout.

```sh
umask 077
node scripts/tgr-group-creators.mjs --all --full \
  > "${AUDIT_DIR:?}/ownership.jsonl" 2> "$AUDIT_DIR/ownership.log"
```

`--all` includes provisioning candidates. `--full` records every result,
including verified creators. Without it the script prints exceptions and
blocked rooms. Each row identifies the exact, case-sensitive group and the
token's pre-audit state.

Require a summary in stderr, `checked == rooms`, `unreadable == 0` and one JSONL
record per selected token for full coverage. The script reconnects, authenticates
and repeats a disconnected read once. A persistent outage can leave the
remaining rooms unchecked. Retry the full audit after fixing connectivity,
identity or read permissions. Never interpret an empty file as clearance.

Exit code 1 indicates failed setup, incomplete reads, multiple creators or
missing creator evidence on a previously confirmed room. Exit code 0 allows
verified foreign creators, which still require action.

## 4. Review before changing any rows

| JSONL status  | Action                                                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ours`        | Preserve existing state and access. Review any already blocked room separately.                                                                                                                   |
| `foreign`     | Compare the single creator with historical admin keys. Hold known or possible key rotations for investigation. Block verified foreign groups.                                                     |
| `multiple`    | Quarantine the room while investigating all creators, even if the current key is among them.                                                                                                      |
| `no_evidence` | The relay completed the read with `creators: []`. Unprovisioned tokens can remain unconfirmed. For prior confirmations, check visibility, event retention and historical records before resuming. |
| `read_failed` | The read failed with `creators: null`. Resolve the error and rerun the census.                                                                                                                    |

Keep the application stopped while any previously trusted room lacks verified
ownership or explicit quarantine. A missing event alone cannot justify a
permanent block. Investigate mismatches between `room_id`, `group_id` and
`sale_address`. Never re-create deleted communities.

For each reviewed foreign group or explicit quarantine, record the reason and
the original row. Use a separate write-authorized session with the following
parameterized statement inside a transaction. Bind the audited `sale_address`,
`group_id`, `state`, `room_id` and `has_nostr_room` in that order. Verify exactly
one intended row changed before committing. Roll back and recheck any mismatch.

```sql
UPDATE token AS t
SET nostr_room_state = 'blocked', room_id = NULL, has_nostr_room = false
WHERE t.sale_address = $1
  AND coalesce(t.nostr_group_id, t.sale_address) = $2
  AND t.nostr_room_state = $3
  AND t.room_id IS NOT DISTINCT FROM $4
  AND t.has_nostr_room = $5
  AND t.nostr_room_state NOT IN ('blocked', 'deleted')
RETURNING sale_address, nostr_room_state, room_id, has_nostr_room;
```

Preserve the membership ledger, identity links, retirement records and valid
access history. Avoid mass resets. Keep quarantines in place pending separate
ownership review. Recheck the resulting rows against the audit before restart.

### Unblocking a room

Nothing moves a room out of `blocked` by itself. Set it back to `none` only
after the foreign group is gone from the relay, or a census shows the group as
`ours`. The provisioning cron then requests the room again, and the creator check
runs again: a group that is still foreign, or a burned ID, blocks it again.

```sql
UPDATE token SET nostr_room_state = 'none'
WHERE sale_address = $1 AND nostr_room_state = 'blocked'
RETURNING sale_address, nostr_room_state, room_id;
```

## 5. Preflight, restart and rollback

In an isolated test environment with disposable PostgreSQL and relay instances,
run the [TGR harness](../test/harness/README.md) and census tests. Confirm that
the integration cases ran with the intended fixtures.

```sh
npm run test:scripts
npm test -- --runInBand src/token-gated-rooms src/notifications/queues/send-expo-notification.queue.spec.ts
```

Verify stale publish and push jobs for blocked rooms are suppressed, late ACKs
cannot restore access, and a bot-owned duplicate respects private, closed
metadata before any member is admitted. Check a recovered member receives no
second welcome. Compare the extra database reads and publish latency under
normal load before raising rate limits.

Resume only the patched release after all reads succeed and every prior room
is verified or individually quarantined. Confirm the expected admin identity,
subscriber connection and queue drain. Compare the `blocked_rooms` warning at
`GET /api/tgr/metrics` with the reviewed count. Watch for new ownership failures,
drift and reconciliation delays. Retain the JSONL, logs, row changes and snapshot
under access control for rollback.

## Rollback

Older code has no `blocked` state. Where `DB_SYNC=true` (testnet), its schema
sync fails at boot while any row is `blocked`, so those rows become `deleted`,
which older code never requests again. Don't use `migration:revert` for this:
it undoes the most recently run migration, which is not
`TgrTokenRoomBlocked1718900000050` when the release has newer ones.

1. Stop consumers again and unset `TG_BOT_NSEC`. Older code adopts any
   unconfirmed room whose relay group lists members, `deleted` ones included,
   so keep relay duties and room push workers disabled on the older binary.
2. Export the blocked rows to the audit directory:

   ```sql
   \copy (SELECT sale_address, nostr_group_id, room_id, has_nostr_room FROM token WHERE nostr_room_state = 'blocked') TO 'blocked-rooms.csv' CSV HEADER
   ```

3. Move them to `deleted`. The `blocked` enum value stays.

   ```sql
   UPDATE token SET nostr_room_state = 'deleted' WHERE nostr_room_state = 'blocked';
   ```

4. Deploy the older image.

To roll forward again, stop consumers, deploy the patched release and set the
exported rows back to `blocked` (only rows still `deleted`). Older code can
leave unconfirmed rooms with a `room_id`, which the patched release never
creates again, so repeat the cleanup from migration 051:

```sql
UPDATE token SET room_id = NULL, has_nostr_room = false
WHERE nostr_room_state IN ('pending', 'failed') AND room_id IS NOT NULL;
```

Then run the audit again before resuming.

## First enable

On a deployment that never published (mainnet), nothing in the database needs
repair, but anyone could have created relay groups for our `ct_` IDs.

1. Apply the release migrations with relay duties still off.
2. Just before setting `TG_BOT_NSEC`, run the census with `--all` as in step 3,
   from the separate audit shell.
3. Remove every foreign `ct_` group and every `9008` delete marker for a `ct_`
   ID from the relay data, then run the census again. Repeat until it reports
   no `foreign` or `multiple` rows.
4. Set `TG_RELAY_URL` and `TG_BOT_NSEC` and start the application.

Until the relay itself reserves `ct_` IDs for its admin key, a group created
between the census and the first publish is only caught when our `9007` meets
it, which blocks the room.
