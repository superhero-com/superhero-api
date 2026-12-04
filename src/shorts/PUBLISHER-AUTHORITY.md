# Publication authority

The current media publisher uses shared-secret HTTPS only. The API exposes
`shorts_http_publication(text,jsonb)` as a SECURITY INVOKER function behind its
authenticated publisher controller. Its fixed search path, explicit action list
and API table-privilege check prevent callers without API authority from using it.
The API verifies exact signed calldata and signatures before persistence.
No publisher database login or signing key is installed on the API host.
See [PUBLISHER.md](PUBLISHER.md) for the HTTP deployment.

The remainder describes the retained legacy SQL boundary used by compatibility
and permission regression tests. Do not deploy it for HTTP media publishing.

## Legacy SQL boundary

The API and isolated publisher have distinct database entrypoints:

- `shorts_api_publication(text,jsonb)` is SECURITY INVOKER and uses the API's
  existing local database authority. It permits only verify, enqueue, status and
  capacity operations. It grants no table permissions and cannot elevate a caller.
- `shorts_publication(text,jsonb)` remains the restricted SECURITY DEFINER signer
  boundary. Its enrolled publisher login has no direct application-table access.

Apply migrations through `1796328000000-ShortsMainnetPublishing`. Both entrypoints
preserve the same immutable intent, queue limits, account locks and transaction
journal. The migration preserves saved bytes, nonces, leases and fee reservations.
Mainnet enrollment is supported; new mainnet journal accounts start paused.

The API owns application data, including its publication journal. Its database
login is therefore trusted to maintain that data; SQL entrypoint restrictions do
not remove privileges already granted to that login. The API holds no signing
key. The publisher independently validates exact calls, signatures, network,
contract bytecode and configured policy before signing or sending.

## Roles

| Legacy enrolled kind | Permitted operations | Excluded authority |
|---|---|---|
| `api` | Verify deployment, check preparation capacity, enqueue a creator's approved video, read that creator's request status | Claim, sign/persist, authorize sending, settle or read raw signed transactions |
| `publisher` | Verify deployment, claim/recover work, persist signed bytes, authorize sending, renew/release claims, record verified outcomes | Enqueue, approve content, change media identity, alter signer policy or directly access application tables |

The API authenticates creator ownership before calling the boundary; passing
an address to PostgreSQL is not authentication. The function also checks that the
address matches the content owner. The signer login is pinned to one network/contract; both entrypoints check
the verified source hash, operator and exact spending policy on every call.
Multiple publisher logins may serve the same contract; lease ownership includes
the actual login OID, token and fence. One operator remains serialized across
contracts by the shared journal account lock.

The capacity operation checks ownership, deployment, current publication policy,
operator pause and operator/creator pending limits. It returns only `ready: true`
or `ready: false`; existing journal entries return false. It creates no reservation
and exposes no queue contents. Concurrent preparation can race for a slot, so final
enqueue repeats the checks under the account lock and rejects a full queue.

## Enrollment

The API initializes a missing journal binding after its runtime metadata is bound.
It preserves existing operator, source, policy and pause values, rejecting conflicts.
Its local login needs SELECT/UPDATE on runtime and content, and ordinary CRUD on
publication accounts, bindings and jobs. No extra API login, password or enrollment
is required. The API entrypoint rejects all signer operations, and the publisher
cannot call it without unrelated table privileges (which its own boundary rejects).

Only the isolated publisher needs enrollment in `shorts_publisher_principals`,
bound to the current login OID and name, network and contract. It receives schema
USAGE and EXECUTE on `shorts_publication(text,jsonb)`, with no direct application
table permissions. Recreating a dropped login does not restore its enrollment.
Legacy enrollment uses the retained NestJS setup service; it is not part of HTTP publisher installation.

The publisher must have LOGIN and no superuser, database/role creation,
replication, RLS bypass, role membership or schema/database CREATE authority.
The signer boundary rejects accidental table/column grants, ownership, access
through dependent views and other user-defined security-definer functions.
Existing explicitly enrolled legacy API clients retain their restricted function
behavior; the hosted API uses its invoker entrypoint instead.

## Verification and recovery

Only the enrolled publisher can persist or settle a transaction. The TypeScript
adapter checks real signatures, exact publication calldata, network prefix and
cost bounds before persistence and validates saved bytes again on recovery/send.
The database enforces immutable intent/bytes, lease ownership, queue limits,
configured costs/nonces/TTL and allowed state transitions. PostgreSQL does not
parse and verify Ed25519 transactions or query the node: the isolated runner must
independently verify canonical chain observations before settlement. Protect its
database credentials together with its signing key.

Both functions have fixed search paths and qualify application relations. The
signer function has no PUBLIC execution grant. The API invoker function is callable
but cannot succeed without the API’s existing table authority. Temporary objects cannot replace its tables. Responses
to the API contain only request ID, status, transaction hash and confirmation block anchor,
or the capacity boolean for preparation checks. API responses omit raw signed bytes. The isolated publisher and trusted database
identities can access the journal; public HTTP clients cannot.

Disabling enrollment immediately rejects further function calls, including a
current claim. A replacement enrolled publisher can recover that claim after its
lease expires. It cannot recall a send already authorized or broadcast. Preserve
the journal and reconcile chain outcomes before resetting accounts, restoring old
backups or removing this boundary. Downgrade refuses active enrollment.

The publisher authority suite uses a disposable loopback PostgreSQL
database in `SHORTS_TEST_PG_URL`, temporary dedicated logins and offline signatures.
It exercises role separation, attempted SQL bypasses, claims, immutable bytes,
policy changes and recovery. It does not establish deployed role configuration,
key custody or live-node finality.
