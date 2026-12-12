# Publication transaction journal

`ShortsPublicationsModule` provides PostgreSQL persistence owned by the API.
The media-host [publisher](PUBLISHER.md) uses authenticated HTTPS operations,
never a database login. Both API invoker functions use the existing API table
permissions and preserve immutable intent, lease fencing and signed bytes.

The media publisher also keeps a durable local journal that serializes signing
across API peers. It verifies chain identity, exact publication calldata and fees,
persists signed bytes locally and through the API, then broadcasts those bytes.
Lost responses recover the same hash. Only the shared-secret publisher endpoint
accepts trusted settlement observations; public creator endpoints do not.

The publisher independently verifies canonical execution and expiry proofs.
The API database login remains trusted to maintain API journal data. The API
has no signing key and the publisher has no API database or Redis credentials.

## Journal guarantees

- Network, contract, operator and source hash must match the initialized runtime.
  Mainnet and testnet are supported. Account policy changes and operator
  rebinding require explicit reconciliation.
- Only the video's creator can enqueue it. Publication identity is immutable:
  ID, creator, CID and byte count cannot be replaced. Admission is bounded per
  operator and creator. Repeating an admitted request returns its existing state.
- At most one claimed or signed job exists per network/operator, even across
  replacement contracts. Database-time leases and increasing fences reject stale
  workers. A pause stops new admission and broadcasting, while outcome
  reconciliation remains possible.
- Signed payloads must have one valid operator signature for the selected network and exactly
  the allowed nonpayable `publish(id, creator, cid, size)` call. Value is zero;
  nonce, bounded TTL, fee and worst-case gas cost are validated before persistence.
  Nested payment/authorization transactions and other contract methods are denied.
- Per-transaction and rolling 24-hour limits reserve the full fee plus maximum
  gas cost at persistence. Unresolved signed transactions remain reserved even
  after 24 hours. A revert does not refund its reservation; this is a conservative
  spending bound, not accounting of actual gas consumed.
- The exact bytes/hash are immutable after persistence. Expired worker leases
  never free an uncertain transaction's nonce or allow another job to bypass it.
  The journal's nonce high-water mark rejects a node view behind recorded work.
- Approval is rechecked before signing and authorizing broadcast. Lost approval
  blocks further sends but retains signed bytes for reconciliation. It cannot
  recall bytes already broadcast or prevent a send that was authorized immediately
  before revocation. Official viewing must continue checking current policy.
- Settlement keeps the signed payload and nonce, requires the configured depth
  of at least three blocks, and accepts an identical acknowledgement retry.
  It does not approve content or update published metadata. Chain indexing remains
  responsible for reorganization-aware earnings and confirmations.

Existing matching publications can enter `reconciled` with a verified historical
key-block anchor, without signing a transaction. This state reserves no nonce or
spending budget. The API still verifies current policy and publication identity.

Never log or return raw signed transactions to browser callers. They contain no
private key but can be broadcast by anyone who obtains them. Keep journal backups
restricted and consistent with deployment/content records. Rollback refuses to
drop an initialized journal. Restoring an old backup alone is unsafe: reconcile
all possibly broadcast transactions against the chain before resuming signing.
A signed job holds the account until canonical settlement or verified expiry.
The publisher can cancel an expired call with an absent hash and proof that its
nonce was unused at a canonical key block after TTL. Cancellation
retains the signature and rolling cost reservation. Its nonce can be reused.

## Validation

`npm run test:shorts` validates real offline signatures. With a
disposable loopback PostgreSQL database in `SHORTS_TEST_PG_URL`, it also exercises
competing connections, budgets, policy changes, failure rollback, lease expiry,
actual process-kill recovery and idempotent acknowledgements. It does not contact
a chain or certify custody, operator recovery, SQL role isolation or deployment.
