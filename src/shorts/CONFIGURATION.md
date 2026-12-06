# Shorts container configuration

The API, web and mobile app each use one URL for the unified Shorts media host:

| Application | Setting | Value |
| --- | --- | --- |
| API | `SHORTS_SERVICE_URL` | `https://shorts.superhero.chat` |
| Web | `VITE_SHORTS_SERVICE_URL` | `https://shorts.superhero.chat` |
| Mobile | `EXPO_PUBLIC_SHORTS_SERVICE_URL` | `https://shorts.superhero.chat` |

Use an HTTPS origin without a path, query or credentials. The media ingress routes
playback, signed private uploads, streaming preparation, moderation and transfer
by path. Internal routes require shared-secret signatures; caller IP addresses are not an authorization requirement.

Shorts API requests use the application's existing API configuration:
`VITE_SUPERHERO_API_URL` on web and the selected network's
`EXPO_PUBLIC_SUPERHERO_TESTNET_API` or `EXPO_PUBLIC_SUPERHERO_MAINNET_API` on mobile.
The API runs separately from the media host. Mobile shared links use
`EXPO_PUBLIC_SUPERHERO_WEB_URL` (default `https://superhero.com`).
The web image carries its public media URL into Express's CSP; standalone Express
servers need the same setting at runtime. Rebuild web/mobile after changing their
public settings. The API receives configuration when its container starts.

## Runtime values, without configuration mounts

Public release, contract artifact and publishing policy are bundled in the API
image and selected by `AE_NETWORK_ID`. Normally omit overrides entirely. For a
separately reviewed release or custom limits, provide complete JSON objects in
`SHORTS_DEPLOYMENT_JSON`, `SHORTS_CONTRACT_ARTIFACT_JSON` and
`SHORTS_PUBLISHING_POLICY_JSON`. Invalid overrides disable the optional Shorts
feature in the API and fail startup in standalone workers. Selecting a
bundled mainnet release enables hosted indexing against that contract; it does not enable a paused contract or start the isolated publisher. See [publisher setup](PUBLISHER.md) for mainnet preparation and its read-only check. Use `AE_NETWORK_ID=ae_mainnet` or `AE_NETWORK_ID=ae_uat`. Hosted Shorts starts automatically when its media URL, environment and shared secret are valid. No enable flag is needed; an old `ENABLE_SHORTS=false` value is ignored. Mainnet still rejects testnet/demo shortcuts.

Inject credentials through the container runtime environment or deployment secret
manager. Never put them in image build arguments, public client variables or Git.

| API setting | Runtime value |
| --- | --- |
| `SHORTS_SERVICE_SECRET` | Shared API/media secret: 64 lowercase hexadecimal characters |
| `SHORTS_SERVICE_ENVIRONMENT` | Matching deployment name on both servers, for example `dev` |
| `SHORTS_SERVICE_KEY_ID` | Matching key identifier, defaults to `v1` |
| `SHORTS_RATE_KEY` | Optional existing rate-limit identity key; otherwise derived from the shared secret |

`SHORTS_SERVICE_SECRET` is the only required shared authentication key. Use the same
value on the API and its matching media connection. It authenticates HTTP requests
and callbacks; it is never used as a PostgreSQL password. Nonsecret URLs, environment
names, network selection and key IDs still identify the corresponding deployment.

Remove `SHORTS_WORKER_DB_CREDENTIALS_JSON` and
`SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON`; neither is read or forwarded by the API
Docker deployment. The coordinator uses the API's existing database configuration
and bounded database pool. Apply migration `1796241600000` through the normal API
migration command. No separate database login, password, enrollment or credential
file is needed. The migration preserves job leases and durable operation receipts.
It does not enable a paused contract or change publication policy.

The API owns PostgreSQL and its application Redis. Media processes receive neither
API database credentials nor API Redis credentials. Media services use `SUPERHERO_API_URL` for the
API HTTPS origin for a single API, or `SHORTS_APIS_JSON` for several APIs sharing one network instance. They keep their own local Redis for queues, durable callback ownership and replay protection.
The shared secret signs the exact request method, target and body with direction,
environment, timestamp and nonce. Both receivers reject replayed requests.

The media host owns S3 access, historical encryption keys, scanner and IPFS tokens.
When `SHORTS_SERVICE_URL` is configured, the API does not require
`SHORTS_IPFS_API` or `SHORTS_IPFS_TOKEN` for media transfers or readiness checks.
The API checks storage through the authenticated `/internal/media/storage-health`
endpoint, bound to the selected network, contract and source hash. Deploy the media
service with this endpoint before deploying the API. A storage outage reports
unavailable playback and `ipfs: false` without terminating the API.
Recursive pin checks use the signed `/internal/media/storage-pin` endpoint. A
configured media origin also enables authenticated HLS readback through streaming,
even when an old `SHORTS_STREAM_VERIFY_HLS=false` value remains in the environment.
Move `SHORTS_PRIVATE_S3_CREDENTIALS_JSON` and
`SHORTS_PRIVATE_ENCRYPTION_KEYS_JSON` to that host. The API requests scoped storage
operations over HTTPS and must not receive either value. Existing object references,
key IDs and encrypted media remain unchanged. If profile uploads use the same
storage, configure the same explicit `PROFILE_MEDIA_STORAGE_CONTRACT` on API and
media. The isolated profile-image worker keeps its own scoped storage configuration.

The media origin automatically selects remote rescans, review previews and original
restaging. The legacy `SHORTS_MEDIA_TRANSFER_RESCAN`,
`SHORTS_MEDIA_TRANSFER_PREVIEW` and `SHORTS_MEDIA_TRANSFER_RESTAGING` flags are
unnecessary; `false` cannot restore direct storage access while the origin is set.
Authenticated review previews work through the API without additional proxy routes.
The API fetches a one-use media ticket, verifies the exact length and SHA-256, and
returns the video with private, no-store caching. Client credentials stay at the API.
Streaming, transfer, version readback and storage callbacks all use the shared
service secret; separate inter-service bearer keys are no longer needed.

Only the isolated publisher receives `SHORTS_OPERATOR_KEY_JSON`, a JSON object
with `secretKey`. Like fee sponsorship runs inside the API using its existing database pool. It starts
automatically with a valid `PROFILE_CHAIN_NAME_PRIVATE_KEY`
and the same wallet transaction queue as sponsored chain-name claims. No extra database login, JSON key file,
standalone process or media-server configuration is required. The public payer
address is derived from that key. Optional `SHORTS_LIKE_SPONSOR_POLICY_JSON`
overrides fee-validation and request-rate defaults; transaction and rolling
spending limits are not used. See [Like sponsorship](LIKE-SPONSORSHIP.md).
Maintenance processes use their own local storage/cleanup roles as applicable.
Media-side maintenance calls the API through `SUPERHERO_API_URL` with the shared
service secret. Never inject every role's secrets into one container.

For JSON values, pass the JSON text itself. Compose/dotenv files may use surrounding
single quotes; those quotes are syntax, not part of the value. With Docker's
`--env-file`, omit surrounding single quotes. Container settings UIs should receive
raw JSON. Restart containers to apply new values or rotate credentials.

## Replace an existing development installation

1. Preserve the active release identity, policies, private objects, encryption ring,
   pending jobs, and IPFS pins. Stop API/media mutation workers during replacement.
2. Apply the API migrations, including durable HTTP operation receipts and the
   API coordinator. The coordinator reuses the API’s existing database login.
   Remove the retired worker credential variables from deployment configuration.
3. Configure both servers with one shared service secret and environment. Route
   private service paths without rewriting their signed request targets. Require
   TLS and valid shared-secret signatures; no caller-IP allowlist is required.
4. Keep storage credentials and encryption keys on media only; supply the API with
   `SHORTS_SERVICE_URL`. Start the media storage endpoint before the API. Start
   ingest/streaming workers once API readiness and matching release checks pass.
5. Remove media connectivity to the API database and application Redis. Verify a
   new upload, worker completion, review, publication and playback, plus denial of
   unauthenticated, replayed and stale requests.
6. Web and mobile use only their public media-origin variable from the table above.
   Rebuild clients when those public values change.

For secret rotation, configure `SHORTS_SERVICE_PREVIOUS_SECRET`,
`SHORTS_SERVICE_PREVIOUS_KEY_ID` and an explicit ISO expiry in
`SHORTS_SERVICE_PREVIOUS_UNTIL` on receivers. The overlap is bounded to 24 hours;
remove those values after rotation. Separate environments must use separate secrets.


## Shared mainnet or testnet media

Multiple APIs may use the same `SHORTS_SERVICE_URL` when they target the same
network and contract. Give each API its own shared secret and key ID from the
media host's private `api-<id>.env` handoff. Its `SHORTS_SERVICE_ENVIRONMENT` is
`mainnet-<id>` or `testnet-<id>`. The API needs only its own credentials, not the
media host's registry or another API's secret. This shares media infrastructure;
it does not replicate private upload or moderation state between API databases.
The API's existing database and Redis credentials stay local to that API.

## GitHub deployments

The SSH deployment workflow forwards keys declared in the root `.env.example`
from the selected GitHub environment's secrets into Docker runtime variables.
Set the shared service secret, matching environment name and media URL there
before enabling Shorts. No separate Shorts database credential or rate key is required. Values are not build arguments.
The workflow warns about missing required Shorts values without blocking API deployment.
If required network or media service settings are missing
or invalid, the hosted API leaves Shorts unloaded: its routes return 404 and no
Shorts providers or background jobs start. Other API features remain available.
Correct the settings and restart the API to enable Shorts.

If the API database is unavailable or its coordinator migrations are missing,
hosted Shorts becomes unavailable. Public Shorts routes and authenticated media
operations return 503, socket admission is denied, and hosted processing jobs do
not start; the rest of the API remains running. Correct the connection or migrations
and restart to restore worker operations. Existing jobs remain stored for retry.
Module initialization failures (including media, contract verification, storage,
database and Redis) and hosted publication, upload, analytics and delivery
readiness failures use the same disabled state. Once disabled, subsequent Shorts
startup checks and indexing catch-up are skipped until restart. Standalone
publishers, signers and maintenance commands retain strict startup validation. They cannot enable partially initialized processing. Release and
contract identity checks remain enforced.
Browser origins are open. Wallet challenges and sessions are scoped to the
request's `Origin`; native clients send their configured website origin too.
`SHORTS_WEB_ORIGIN` is not required. Shorts rate limits reuse the API's normal client-IP handling; there is no separate
`TRUST_PROXY` requirement for Shorts or API-to-media authentication.

## Diagnose disabled startup

An authenticated `GET /api/shorts/internal/health/startup` remains available when
an optional startup check disables Shorts. Use the same request signature and
replay protection as other service requests. Its `initialized` field describes
startup only; playback health remains the live dependency check. A failed response
includes the first component and an allowlisted reason, never raw errors, SQL or
credentials. Missing or invalid signatures return 401; unavailable replay storage
returns 503. Public Shorts operations continue to return 503 until corrected
configuration or dependencies are applied and the API is restarted.
