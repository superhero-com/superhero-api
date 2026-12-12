# Zero-payment Likes and network-fee sponsorship

The schema-2 contract accepts nonpayable `like(id, expected_config_version)` calls. A Like transfers zero AE and creates no reward liability. The viewer approves that exact inner transaction in their wallet; the existing chain-name sponsor account pays its network fee with `PayingForTx`.

The sponsor runs inside the normal `superhero-api` NestJS process and uses the API's own PostgreSQL connection settings. It supports `ae_mainnet` and `ae_uat`. `superhero-shorts` does not sign Likes, run this worker or access the API database.

## Runtime configuration

Apply the normal API migrations and configure the existing Shorts release for the selected network. Mainnet uses `AE_NETWORK_ID=ae_mainnet`; testnet uses `AE_NETWORK_ID=ae_uat`. Both demo authentication and auto-approval must be off. The bundled release and artifact are sufficient; no configuration file paths are needed.

Sponsorship starts automatically when `PROFILE_CHAIN_NAME_PRIVATE_KEY` is configured and valid. There is no API enable flag; old `SHORTS_LIKE_SPONSOR_ENABLED` values are ignored and are no longer forwarded by deployment. Hosted Shorts similarly starts from its valid network, media URL and shared credentials without `ENABLE_SHORTS`.

The API reuses `PROFILE_CHAIN_NAME_PRIVATE_KEY`, including its existing supported encoded, hex or base64 format. No additional key or funding wallet is required. The public fee-payer address is derived from that key. Its existing basic account needs sufficient AE on the selected network. It must be separate from the contract owner, pending owner, operator and treasury, and must not be shared by API installations with independent databases. Replicas of one API deployment may share the key because they share the same durable journal and leases. Never put the key in a client environment, image build argument, source control or media container.

No separate database password, role enrollment or worker process is needed. The migration adds an API-owned SQL boundary that runs with the existing API login's privileges. Startup binds the payer to the existing verified `shorts_runtime` deployment. Existing identity, policy, pause and quarantine records are preserved; changing a key or policy cannot silently overwrite an active journal.

Missing or invalid sponsor configuration disables sponsorship without stopping the API or video services. Transient node/database initialization failures retry in the background. An unfunded payer is not advertised as available; funding it can restore availability without restarting. The API deployment workflow forwards the keys listed in `.env.example` from its environment secrets.

## Fees and request limits

The API quotes the current SDK/node gas price and inner/outer fees. The viewer pays zero; the fee payer pays the actual network transaction charges. There is no `maxTransactionCost` or `rollingCostLimit`. The migration removes those retired policy fields while preserving transaction records and costs.

Optional `SHORTS_LIKE_SPONSOR_POLICY_JSON` overrides the following defaults:

```json
{
  "gasLimit": 100000,
  "gasPrice": "100000000000",
  "maxFee": "100000000000000000",
  "maxPending": 10,
  "maxActorPerDay": 20,
  "maxRequestsPerDay": 100,
  "ttlBlocks": 20
}
```

Amounts are integer aetto strings. `gasPrice` and `maxFee` are validation ceilings, not amounts sent to a wallet as fixed fees. The public quote derives from current node pricing, adds fee-size headroom, and stays within those ceilings. Admission checks the signed transaction against that quote. Gas is bounded to 200,000, gas price to 100 billion aetto, each inner/outer fee to 10^17 aetto and TTL to 50 key blocks. These checks prevent callers from substituting inflated transactions. The actual transaction is built and charged using network pricing.

Pending-queue, per-wallet and whole-payer daily request counts remain enforced. IP/global admission runs before signature validation. The payer's request limits apply across its contracts. Cost fields remain in the immutable transaction journal for reconciliation; they no longer enforce a per-transaction or rolling spending budget.

## Admission and transaction recovery

`POST /shorts/like-sponsorships` accepts `{id, videoId, signedInnerTx}`. The signed Like authenticates only this action; no Studio session is needed. The API derives the actor from the signature and verifies the exact network's `-inner_tx` domain, pinned contract, Like method, video, expected configuration version, zero amount, basic account signature, fees and finite TTL. A supplied body address cannot substitute for this proof. Other Studio operations keep their session authentication.

The public configuration advertises `likeSponsorship.authorization: "signed-like"` only when available. The UUID, signed bytes and inner hash are immutable. After an uncertain acknowledgement, retry the identical request rather than creating a new nonce or transaction.

The API's worker independently verifies release bytecode, ownership, live configuration, migration state and signatures. It reads the nonce and simulates the exact call at one block hash before signing. Deterministic failure or a nonce gap rejects the request; a transient read failure remains unresolved. A fenced database lease reserves the exact unsigned outer envelope, nonce and cost. Restart reuses that envelope. Signed bytes must be committed before broadcast, and retries only rebroadcast those same bytes.

`GET /shorts/like-sponsorships/:innerHash?address=...&contract=...` reports bounded public observations. `tx` is the inner hash and `sponsoredTx` identifies the fee-payer envelope; signed bytes are never returned. Clients complete notifications and refresh the UI on verified successful mined execution, and report mined reverts/errors immediately. They do not wait for the later three-confirmation accounting settlement. A missing transaction or node outage remains unknown.

An immutable rejection without a persisted outer returns `neverSubmitted=true`. Persisted transactions expire only after stable canonical evidence at least three key blocks past TTL and proof that the payer nonce was not consumed. The retained expiry anchor is checked again on later observations. An unknown consumed nonce or a changed settlement anchor quarantines the payer for reconciliation. Never erase jobs, reset nonce history or replace keys to bypass a pending transaction.

An explicit database `paused` state stops new admission/signing and rebroadcasts while retaining observation and settlement of already-signed transactions. Startup never clears a pause or quarantine. Keep the original key and journal available when reconciling pending transactions.

Name claims, profile rewards and Likes use one normalized wallet queue and a PostgreSQL advisory lock shared by API replicas. Pending or quarantined Like journal entries block other spends after a restart. Name claims defer without consuming their failure retry allowance; Likes defer while another transaction is in the node mempool.

The Like journal serializes payer nonces: one reserved/signed transaction remains active until accounting settlement or proven expiry. This prevents competing API replicas from paying twice, but limits throughput to one Like per settlement window per payer. Higher throughput needs an ordered multi-nonce recovery design.

## Legacy standalone recovery

The earlier standalone Nest entrypoints and restricted-role SQL boundary remain for recovery of existing deployments. They are not required by hosted API sponsorship. Their `SHORTS_LIKE_SPONSOR_DATABASE_URL`, `SHORTS_LIKE_SPONSOR_KEY_JSON` and `SHORTS_LIKE_SPONSOR_RECOVERY` settings are rejected by the hosted configuration so it cannot accidentally use a second database or signer. Recovery must preserve the original account, release and journal.

## Local verification

Run `npm run test:shorts`. To include real PostgreSQL migrations, authority, concurrent leases and restart recovery, set `SHORTS_TEST_PG_URL` to a disposable loopback database whose test administrator may create random schemas and roles. Never use a shared or production database. Chain transport is simulated in these tests; live wallet testing is still needed after deployment.
