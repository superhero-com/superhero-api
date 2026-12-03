# Publication worker

The hosted API saves publication intent in PostgreSQL and acknowledges it without
waiting for IPFS. Its existing [lifecycle worker](LIFECYCLE.md) pins and verifies the
approved package under a renewable claim, then enqueues the signing request.
Before media work, it checks the operator and creator queue limits. A full or
paused queue defers preparation; this preflight does not reserve a signing slot.
An interrupted attempt can reuse an existing recursive pin after verifying its
files, while final queue admission still enforces the limits atomically.
A separate NestJS process
verifies and signs the contract call, saves its exact signed bytes, submits them,
and waits for chain confirmation. The API holds no operator signing key. Public
video delivery starts only after confirmation and the current content policy allow it.
The browser follows the same request after interruptions; a retry cannot create a
second signed transaction for that request.

The signing runtime accepts the bundled mainnet and testnet releases. It verifies
network, bytecode, contract identity, operator and policy before signing, and refuses
paused contracts. New mainnet journal accounts also start paused. Neither API
startup nor repeated setup unpauses an existing account.

## Configure and start

1. Apply all API migrations, including `1796328000000-ShortsMainnetPublishing`.
   The API uses its existing local database connection. Only the isolated publisher
   needs a separate least-privilege database login. Both processes run on the API
   host; the media host receives neither database credentials nor signing keys.
2. Select `ENABLE_SHORTS=true` and `AE_NETWORK_ID=ae_mainnet`. For testnet use
   `AE_NETWORK_ID=ae_uat` with `SHORTS_TESTNET_MVP=1`. Omit demo settings on both.
   Public release, artifact and policy ship in the image; no configuration mounts
   are required. Optional JSON overrides must match across setup, API and publisher.
   The bundled limits are 0.002 AE per transaction and 0.01 AE over 24 hours,
   including maximum gas reservations and unresolved older transactions.
3. Run `npm run shorts:publisher:setup` with the migration login's normal `DB_*`
   values and `SHORTS_PUBLISHER_DB_ROLE=shorts_publisher`. Supply
   `SHORTS_PUBLISHER_DB_PASSWORD` as 64–128 lowercase hexadecimal characters only
   when creating that login. Existing login passwords are never changed by setup.
   Alternatively pre-create the restricted login and omit the password here.
   Do not supply a signing key to setup. No extra API publication login is needed;
   `SHORTS_PUBLISHER_API_ROLE` is retained only for explicitly enrolled legacy clients.
   Setup initializes immutable deployment bindings and enrolls the publisher.
   On PostgreSQL installations with public schema creation enabled, revoke
   `CREATE ON SCHEMA public FROM PUBLIC` before enrollment; preserve required
   application-specific grants. The publisher check rejects excessive authority.
4. Set explicit retained upload limits with `SHORTS_MAX_RETAINED_UPLOADS` and
   `SHORTS_MAX_RETAINED_SOURCE_BYTES` in the setup environment when changing the
   [retained upload budget](UPLOAD-BUDGET.md). Omission preserves existing limits.
5. Prepare the isolated publisher environment from [publisher.env.example](publisher.env.example).
   `DB_*` points to its restricted login in the API database. Inject
   `SHORTS_OPERATOR_KEY_JSON={"secretKey":"..."}` only into that process at runtime.
   Never put the owner/deployer key, service secret, storage or media credentials in it.
   The operator account must be dedicated to this publisher.
6. Run `npm run shorts:publisher:check` using that isolated environment. It checks
   key identity, database enrollment, exact policy, node/contract identity, contract
   pause, journal pause and operator balance without signing or submitting a
   transaction. Its output contains only public identities and readiness values.
   Exit 0 means ready; exit 2 means valid but paused or insufficiently funded;
   exit 1 means a failed configuration, identity or dependency check.
7. After reviewing activation, fund the operator and enable publishing on the
   existing contract through its owner's reviewed administration flow. Separately
   run `npm run shorts:publisher:setup -- resume` with the setup environment to
   unpause the exact initialized journal account. This command does not change
   contract settings, keys or spending policy. Repeat the check and start the
   publisher with `npm run start:shorts:publisher`.

[The publisher Compose file](../../docker-compose.shorts-publisher.yml) runs on the
API host's existing database container network with no published ports. Set
`SHORTS_API_IMAGE` to the reviewed API image digest and `SHORTS_API_DOCKER_NETWORK`
to that network. Its environment explicitly includes only network selection,
publisher database credentials and the publisher key. It uses bundled public
configuration. Run the `publisher-check` service with the `check` profile first;
start the `publisher` profile only after readiness passes. Runtime values are
injected by the deployment system; no environment value points at a secret file.

To stop new admissions, use `npm run shorts:publisher:setup -- pause`. Already
signed transactions still require reconciliation. Preserve journal rows and exact
signed bytes; never clear them to restart publication. Keep the publisher's
90-second shutdown grace period.

Set a log rotation budget for the publisher process in your deployment. Export required operational logs to your controlled
logging system before they rotate. This log cap does not bound PostgreSQL/WAL,
backups or other host storage, and is separate from media retention. Reserve and
monitor aggregate space across replicas and stopped containers; never delete
publication journal rows or backup generations to relieve pressure automatically.

## Behavior and recovery

- One unresolved transaction per operator, across contract bindings. Concurrent
  processes use database leases and fences; a replacement recovers the saved bytes.
- A node timeout or lost submission response triggers observation of the same hash.
  Only the saved bytes may be resent. Pending or expired transactions never receive
  a replacement nonce automatically.
- Each attempt has a 120-second work deadline spanning all node calls, in addition
  to the 8-second deadline for each individual HTTP request and response body.
  Lease expiry, a failed renewal or process shutdown cancels in-flight node HTTP.
  Renewals use a conservative local lease deadline measured from before the database
  request; a late acknowledgement cannot revive an expired attempt. A stopped attempt
  cannot start signing or advance to another publication phase.
- Cancellation does not undo a submitted transaction or a database write already
  in progress. The process drains outstanding [bounded SQL](DATABASE.md) before
  starting another attempt. On shutdown it leaves the durable lease to expire,
  without starting a release query; a replacement then observes the saved hash.
  Keep the Compose 90-second shutdown grace period. The 120-second work deadline
  is not a hard process-exit deadline: SQL drain and fenced release can add time.
- Existing matching publications are adopted after a stable historical chain read,
  without another signature. Confirmed jobs retain their block anchor; the API
  checks it again before marking content published.
- Current approval is checked at admission, signature persistence and send
  authorization. Revocation prevents future sends; a transaction already sent
  cannot be recalled. Delivery still checks the current policy independently.
- An absent transaction can be cancelled when the publisher verifies an unchanged
  canonical key block beyond TTL at the configured accounting depth, with the
  operator nonce still unused at that block. If the nonce has since advanced,
  it checks historical state at TTL + 1. A fresh hash lookup must still be
  absent. The journal retains the bytes, hash, cost and expiry anchor, and the next
  request can use the chain's next nonce. Retrying the cancelled ID returns its
  terminal status. The API rechecks the expiry anchor before returning that
  status. A node behind the last proven account nonce cannot advance the journal.
  Unavailable history, pending hashes and ambiguous consumed
  nonces keep the job under observation.
- Publisher replicas provide recovery, not parallel throughput for a shared operator.
  The single unresolved transaction rule serializes publications until confirmation.
  Measure queue age and chain confirmation time before opening admission further;
  adding replicas or shortening polling cannot remove that limit.
- Pause through the protected account policy using the administrative process.
  The isolated signer login cannot modify policy or enrollment. Policy changes require a
  coordinated update of the runtime policy JSON and protected database binding.
- Back up the journal with its deployment bindings and role enrollment. Restore and
  reconcile before restarting signing; restoring an older database without checking
  chain nonce/history can lose evidence of already submitted transactions.

The database trusts the restricted publisher's observations. Its runtime checks
node network, contract bytecode, caller, calldata, canonical block membership and
confirmation depth; a malicious configured node, compromised signing process or
deep reorganization remains an operational trust boundary. Confirmation depth is
not absolute finality. Never use these request states as a replacement for the
shared MDW accounting/indexing plugin.

`GET /api/shorts/:id/publication` is creator-authenticated and returns progress.
`POST /api/shorts/:id/publish` returns 202 while pending, or 200 after publication.
`preparing` means intent is saved but media verification has not yet admitted a
signing request; `queued`, `claimed` and `signed` reflect the publication journal.
Storage capacity pauses retain that intent and retry through the lifecycle queue.
They do not cause a new wallet signature or reset the signer queue's limits.
Neither endpoint returns raw signed bytes or submits a browser wallet transaction.
Run `npm run test:shorts` with a disposable local `SHORTS_TEST_PG_URL` to exercise
publication recovery and publisher permissions. These tests use unfunded fixture keys and simulated
node observations. Live-node staging verification is a separate deployment check.
