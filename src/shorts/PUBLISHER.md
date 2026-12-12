# Publication worker

The API saves creator publication intent in its own PostgreSQL database. Its
lifecycle worker verifies and pins the approved package, then queues publication.
The publisher runs in **superhero-shorts on the media host** and communicates only
through authenticated HTTPS. No cross-server database or Redis access is required.
The API holds no operator signing key.

## Configure and start

1. Apply API migrations through `1796392800000-ShortsPublicationTransactionCosts`. The API uses
   its existing database login and initializes missing publication bindings.
   Existing bindings, pause state and signed journal rows are preserved.
2. Use `ENABLE_SHORTS=true` and `AE_NETWORK_ID=ae_mainnet`. Testnet uses
   `AE_NETWORK_ID=ae_uat` and `SHORTS_TESTNET_MVP=1`. Release, artifact and publication
   policy are bundled in the image. Do not enable demo settings.
3. Keep the existing `SHORTS_SERVICE_ENVIRONMENT`, `SHORTS_SERVICE_KEY_ID` and
   `SHORTS_SERVICE_SECRET` matching the media peer. No additional publisher key,
   publisher database login, key file or publisher process is needed on the API
   host. Optional JSON release/policy overrides must match both services.
4. Follow the [media publisher installation guide](https://github.com/superhero-com/superhero-shorts/blob/develop/ingest-worker/PUBLISHER.md)
   to initialize its durable journal, inject the dedicated operator key, check
   readiness and activate publishing. New mainnet API queues start paused.
   Restarting either service never resumes a paused queue.

The shared-secret route `POST /api/shorts/internal/publisher/v1/operations` accepts
only scoped publication operations. It checks HMAC audience, environment,
request body, freshness and nonce replay protection before any queue access.
It rejects changes to network, contract, source, operator or publication policy.
The API's `shorts_http_publication` function uses existing API table authority;
it creates no database login and grants no additional table privileges.

## Behavior and recovery

- The media publisher durably stores exact signed bytes before API persistence
  and broadcast. It serializes the dedicated operator across all configured APIs
  and retains a global nonce floor and transaction cost history.
- The API checks approval at queue admission, signed persistence and broadcast
  authorization. The publisher separately verifies network, contract bytecode,
  exact calldata, signatures, operator and sufficient wallet balance.
- Database leases and fences reject stale API operations. Bounded HTTP deadlines,
  lease renewal and shutdown cancellation stop late signing/broadcast phases.
- Lost responses recover the same hash and bytes. Expiry releases an unused nonce
  only after canonical chain evidence; signed history remains in both journals.
  A missing or unavailable owning API never redirects signed work to another API.
- Pausing stops admissions and authorization. Already signed work must continue
  to reconcile, including while contract publishing is disabled.
- Publication fees follow the transaction's node-reported gas price and simulated
  gas usage. The signer adds gas headroom and checks the complete fee plus gas
  allowance against its balance before signing. The chain charges the transaction
  fee plus gas actually consumed; journals retain each signed cost allowance.
  There is no configured per-transaction or rolling spending cap. Legacy
  `maxTransactionCost` and `rollingCostLimit` policy fields are ignored and the
  migration removes them from stored bindings without changing jobs or pause state.
  Deploy the matching media publisher image with this API migration.
- The client completes publication notifications on mined, verified successful
  execution. Additional accounting confirmation depth is separate from UI success.

`GET /api/shorts/:id/publication` is creator-authenticated and returns progress.
`POST /api/shorts/:id/publish` returns 202 while pending, or 200 after publication.
`preparing` means media verification has not yet admitted a signing request;
`queued`, `claimed` and `signed` reflect its durable publication journal.
Public creator endpoints never expose signed transaction bytes.

The API trusts authenticated publisher chain observations. The publisher checks
canonical block membership and execution; a compromised publisher, malicious
configured node or deep reorganization remains an operational trust boundary.
Retain both journals and reconcile before restoring older backups. Never clear
rows or recreate a publisher volume to work around a stuck transaction.

The old SQL signer boundary remains for existing journal compatibility and
regression tests. Do not deploy that signer or enroll its database login for the
HTTP media architecture. Retained-upload budget administration is separate from
publisher runtime configuration; see [UPLOAD-BUDGET.md](UPLOAD-BUDGET.md).
