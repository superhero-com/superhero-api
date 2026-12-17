# Token room ownership and privacy rollout

Track each deployment separately through the hold. Record the release SHA, the
deployed revision, the database, the chain network, the relay and the current
and previous relay admin public keys.

## 1. Verify publication history

| Deployment         | Known history                                                                         |
| ------------------ | ------------------------------------------------------------------------------------- |
| Develop mainnet    | 6,304 rooms were created before creator verification.                                 |
| Develop testnet    | No room IDs were present on 2026-12-15. Verify subsequent activity.                   |
| Production mainnet | Relay duties had never been enabled when previously reviewed. Verify current history. |
| Production testnet | Confirm with the deployment and relay operators.                                      |

Check previous databases, bot keys and deployments sharing the relay. Verify
the relay reserves `ct_` IDs for its administrator and denies creation and
deletion of those groups by other keys. Use an isolated relay to test the
reservation before enabling it in production.

## 2. Establish the deployment hold before merging

A push to `develop` or `main` builds an image and automatically starts both
network deployments for that branch. Disable the Dockerhub workflow before
merging. Cancel existing runs and confirm the jobs and any remote SSH commands
have stopped. Suspend any other deploy automation or restart controller for the
affected replicas. Keep the hold in place until all affected deployments finish
the audit.

```sh
gh workflow disable dockerhub.yaml
gh run list --workflow dockerhub.yaml
```

[GitHub workflow disable and enable procedure](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows)

## 3. Drain and stop application processes

Stop new work and gracefully drain active jobs before stopping every API
replica, relay subscriber, publisher, indexer and Expo push worker connected to
the deployment's database and Redis namespace. Disable restarts and verify that
no consumer can claim another job. Preserve the backlog for the patched
release. Keep the relay available to the authenticated audit client.

Removing `TG_BOT_NSEC` alone leaves queued Expo deliveries active. The publish
processor also resumes paused queues when it boots, so keep ordinary
application processes stopped during the hold.

## 4. Preserve snapshots and confirmations

Take a restorable database snapshot and record the relay's backup reference.
Use a protected `AUDIT_DIR` outside the checkout and load the deployment's
`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD` and `DB_DATABASE` from its
secret manager. Use read-only database access for captures and census runs.

```sh
umask 077
node scripts/tgr-group-creators.mjs --capture-confirmations \
  > "${AUDIT_DIR:?}/prior-confirmations.json"
```

Capture before any migration that can clear historical markers. Migration
`1718900000051` clears legacy room IDs and flags on pending and failed rooms.
If it already ran, use available pre-migration snapshots and relay records to
recover missing confirmations. On the two develop deployments it had no rows
to clear as of 2026-12-15. Keep one record per token and resolve discrepancies
in its group ID before combining captures. Use an empty manifest only after
deployment history establishes that no rooms were published.

## 5. Migrate with consumers stopped

Build the reviewed merge SHA in a controlled build with the usual private
dependency build secret while automatic deployment is disabled. Record the
image digest. Run `npm run migrate:prod:locked` from that image with an explicit
command override, the deployment's database environment and its Docker network.
This invokes the locked migration runner on its own. Keep the normal image
startup command and its consumers stopped.

## 6. Run the ownership and privacy census

In the audit shell, supply `TG_RELAY_URL`, `TG_BOT_NSEC` and `AE_NETWORK_ID` for
this deployment. The audit checks the NIP-11 relay admin and authenticates via
NIP-42. Run from the reviewed release with its runtime dependencies installed.

```sh
node scripts/tgr-group-creators.mjs --all --full \
  --prior-confirmations "${AUDIT_DIR:?}/prior-confirmations.json" \
  > "$AUDIT_DIR/ownership-before.jsonl" 2> "$AUDIT_DIR/ownership-before.log"
```

`--all` includes provisioning candidates. `--prior-confirmations` keeps
historical and requeued rooms in scope regardless of their current state or
provisioning thresholds. Verify `checked == rooms`, `unreadable == 0`, and one
JSONL record per selected room. The script fails on missing or changed
manifest group IDs, incomplete reads and unresolved historical targets.
For bot-owned historical groups, compare the authoritative chain privacy with
the relay's kind `39000` state. Correct metadata includes `closed`, excludes
`open` and has exactly one of `private` and `public`, agreeing with the chain.

| Result        | Action                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------- |
| `ours`        | Preserve the room mapping. Review any privacy mismatch and any deleted room that still serves metadata. |
| `foreign`     | Compare the creator with historical keys and quarantine the mapping if ownership cannot be verified.    |
| `multiple`    | Quarantine the mapping and investigate all creators.                                                    |
| `no_evidence` | Investigate every historical confirmation. Check retained events and relay records.                     |
| `read_failed` | Resolve identity, connectivity or permissions and rerun.                                                |

For a reviewed quarantine, record the reason and original row. In a separate
write-authorized session, bind the audited sale address, group ID, state,
room ID and confirmation flag inside a transaction. Verify that exactly one
intended row changes.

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

Preserve memberships, identities, retirement records and access history.

## 7. Verify policy and recompute eligibility

Run the one-shot recovery command in the reviewed image with database
write access and the deployment's chain configuration. Use the same
Docker network as the migration command and override the image command.

```sh
node dist/token-gated-rooms/recover-room-policies-main.js \
  --prior-confirmations "${AUDIT_DIR:?}/prior-confirmations.json"
```

The command runs the confirmed-room policy recovery without starting API,
Bull or relay consumers. Migration `1718900000054` marked every room policy
unverified, so it reads each room's authoritative policy, including changes
made during the hold, and recomputes eligibility before marking it verified.
Require a successful exit. Resolve failed chain reads and rerun before
enabling grants.

## 8. Repair visibility and reconcile relay access

Run the targeted repair against the reviewed historical manifest. Use
read-only database credentials and the relay admin identity. The repair
revalidates each target's group and ownership, reads its chain policy,
publishes the visibility edit directly with kind `9002` and reads back
`39000`. Confirmed rows keep their state and group ID, including rooms with
zero market cap or fewer than two holders. A subsequent run skips rooms
already serving the correct metadata.

```sh
node scripts/tgr-group-creators.mjs --repair-visibility \
  --prior-confirmations "${AUDIT_DIR:?}/prior-confirmations.json" \
  > "$AUDIT_DIR/visibility-repair.jsonl" 2> "$AUDIT_DIR/visibility-repair.log"
```

When the historical manifest is empty, record that there are no historical
repairs and continue. Keep any ownership conflicts, unreadable or open groups,
and stale metadata after an acknowledged edit on the exception list. Have the
relay operator contain each unresolved exposure before resuming. Confirm the
specific group and affected historical events are inaccessible to unauthorized
clients. A database quarantine only protects application access and queues.

With the relay operator, read the current kind `39002` members and kind
`39001` admins for each historical group still in service. Compare the relay
pubkeys with the recomputed `room_membership`, current identity links,
`room_retired_pubkey`, and chain moderator and mute state. Account for
configured relay admins and reviewed in-flight reorg holds. Remove confirmed
unauthorized members, demote obsolete moderators and re-read the relay lists.
Review pending Expo room notifications and `worker:room-notify` jobs against
current room access. Remove or suppress reviewed jobs that would deliver room
content, activity or access notices to unauthorized recipients before starting
the push workers. Retain the list of removals, demotions and contained groups
with the audit records.

## 9. Verify every historical target

Repeat the full census with the same manifest and compare both reports.
Require a complete read and a record for every historical group. Each target
must have verified ownership, closed metadata matching the chain, and
reconciled access, or documented relay-side containment verified by the relay
operator. A nonzero audit result requires resolving the cause or recording
the specific verified containment for each flagged group. Keep the deployment
held on incomplete reads and unaccounted targets.

## 10. Resume one deployment at a time

Start the audited image digest for one deployment. Restore its relay
configuration and resume its workers after confirming the final audit.
Check the relay admin identity, subscriber connection, membership
reconciliation, access notifications, and the `blocked_rooms` warning at
`GET /api/tgr/metrics` before moving to the next deployment. Retain the
snapshots, manifests, JSONL and changes under access control. Re-enable the
Dockerhub workflow after the affected deployments have cleared the hold.

## Rollback

Hold deployments and stop consumers again. Keep relay and Expo room work
stopped on any older binary. Older builds can adopt unconfirmed foreign groups.
Where an older build uses `DB_SYNC=true`, export blocked rows before moving
them to `deleted` for schema compatibility. Leave the enum migration in place.

```sql
\copy (SELECT sale_address, nostr_group_id, room_id, has_nostr_room FROM token WHERE nostr_room_state = 'blocked') TO 'blocked-rooms.csv' CSV HEADER
UPDATE token SET nostr_room_state = 'deleted' WHERE nostr_room_state = 'blocked';
```

On roll-forward, restore the exported rows that are still `deleted` to
`blocked` while consumers remain stopped. Capture confirmations before any
cleanup of requeued rows. Preserve the original manifest and include any
additional historic IDs in the next audit.

## Relay data cleanup

Use the relay's supported maintenance procedure with consumers stopped.
Take a restorable relay backup. Record the approved group and relay record
IDs and account for other deployments sharing the relay. Preserve
intentionally deleted groups and their delete markers. Verify each change
against the approved list and repeat the audit before resuming.
