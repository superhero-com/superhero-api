# Direct creator uploads

The browser sends video chunks directly to the private MinIO/S3 bucket. The API
authorizes the creator, reserves capacity, signs temporary upload URLs, checks
object metadata and queues preparation. It does not receive video upload bodies.

```mermaid
sequenceDiagram
  participant B as Creator browser
  participant A as Superhero API
  participant S as Private MinIO
  participant W as Media worker
  B->>A: Create upload (title, size, checksum)
  A->>A: Authenticate + reserve PostgreSQL upload budget
  loop Missing 1 MiB chunks
    B->>A: Prepare chunk (plaintext checksum)
    A-->>B: Object-scoped encryption key and nonce
    B->>B: Encrypt chunk with AES-256-GCM
    B->>A: Authorize upload (ciphertext checksum)
    A-->>B: Signed PUT URL (up to 5 minutes)
    B->>S: PUT encrypted chunk directly
    B->>A: Acknowledge chunk
    A->>S: HEAD: verify stored length and checksum
  end
  B->>A: Finish
  A->>S: Small encrypted source manifest
  A->>A: Atomically enqueue preparation
  W->>S: Read and verify source chunks
  W->>W: Decrypt, verify whole-video checksum, decode and scan
  Note over W,S: Existing approval, IPFS publication and HLS pipeline follows
```

## Configure

1. Keep the existing bucket private, with no anonymous read, write or listing.
   Use scoped API credentials for `PutObject` and `GetObject`/`HeadObject` within
   the configured prefix. Keep worker credentials separate. No credentials are
   placed in the website environment.
2. Expose the MinIO **S3 API**, using a trusted HTTPS certificate, on an upload
   origin such as `https://uploads.example.com`. Keep its administration console
   private. Preserve the original Host, path, query and signed headers at the
   reverse proxy; do not rewrite the bucket path. Avoid buffering request bodies
   in the proxy. Apply ingress rate/concurrency limits and a maximum object body
   of 1 MiB + 36 bytes to browser PUT traffic. Do not apply this small cap to
   internal worker output writes, which can be larger.
3. Set `SHORTS_SERVICE_URL=https://shorts.superhero.chat` on the API.
   The unified ingress routes both API storage requests and browser uploads to the
   same private bucket. The origin must be reachable by the browser and API.
   Region and path-style settings must agree; workers retain their private endpoint.
4. Allow the website's exact origin in the bucket/provider CORS configuration.
   Allow `PUT`, and request headers `Content-Type`, `Cache-Control`,
   `If-None-Match`, `x-amz-checksum-sha256`. Allow normal preflight `OPTIONS`
   through the proxy. Browser requests use no cookies or Studio bearer token.
   CORS is browser policy, **not** authorization; the signed request remains
   mandatory. Example AWS-compatible bucket CORS configuration:

   ```json
   {"CORSRules":[{"AllowedOrigins":["https://superhero.stream"],"AllowedMethods":["PUT"],"AllowedHeaders":["content-type","cache-control","if-none-match","x-amz-checksum-sha256"],"MaxAgeSeconds":300}]}
   ```

   Apply the provider's equivalent configuration if the installed MinIO release
   uses server-wide CORS settings. Do not make the bucket public to fix CORS.
5. Set `SHORTS_UPLOAD_ORIGIN` to the same public origin on the web Express server,
   so its CSP permits the browser connection. For other hosting systems, add that
   exact origin to `connect-src` in their CSP.

## Deploy in order

Apply migration `1791763222001-ShortsUploadAdmission`. It adds bounded per-part
permission records to upload sessions and preserves all existing records.
Deploy updated media workers **before** enabling the new API and web client:
workers must support the `SHPRIV02` envelope. Old encrypted objects still use
`SHPRIV01` and remain readable. Keep old encryption keys until their objects are
retired under the agreed retention policy.

Deploy API and web together. Hosted upload status advertises
`transport: "direct-s3-v1"`. Studio requires this capability to start an upload.
Hosted `POST /upload` and `POST /uploads/:id/parts/:index` reject before parsing
binary bodies. Old browser tabs must refresh. There is no proxy fallback on a
storage outage. Resuming an older upload skips its already accepted chunks and
sends missing chunks directly to storage.

## Verification and boundaries

- Check browser network traffic: file bodies go to the storage origin; API calls
  carry only JSON metadata. Finish may write a small encrypted JSON manifest.
- Each signed PUT fixes the key, exact encrypted length, SHA-256 checksum and
  `If-None-Match: *`. MinIO must enforce all of these and return the actual stored
  checksum on `HEAD` with `ChecksumMode: ENABLED`. Test against the installed
  version: wrong size/checksum must fail; an existing key must return 412.
- A permission is not a received chunk. The completion endpoint verifies storage
  metadata before recording it. A worker independently checks authentication tags,
  every plaintext hash and the whole-video hash before decoding or approval.
- First permission/checksum per part wins under a PostgreSQL lock. Retries reuse
  the key and nonce; a conflicting payload requires a new upload. Never log
  permission responses, derived keys or signed URL query strings.
- The browser receives a derived key for its own chunk only, never the server's
  master key. Encryption remains useful for private storage; it does not make
  the creator's own uploaded content inaccessible to that creator.
- Permissions expire within five minutes, or earlier at session expiry. Already
  issued URLs remain usable until expiry even after logout. They cannot read,
  list or overwrite objects. Invalid/abandoned objects consume the reserved
  budget; expiry does not refund it. Inventory includes issued object references.
  Automatic deletion remains disabled.
- This change removes the **upload** data path from the API. Private previews,
  rescans and the durable lifecycle job that pins prepared media still read video
  in the API process. The separate publisher only handles on-chain registration.
  Public playback remains on streaming.

Run `npm run test:shorts` for signing, envelope and completion
checks. Set `SHORTS_TEST_PG_URL` to an isolated loopback database to include
concurrent reservation tests. Test a browser upload
against the configured MinIO origin before enabling traffic.

## Upload capabilities and original files

`GET /config` advertises `uploads.version = 1`, the transport, source format,
maximum source bytes, 1 MiB part size and 2–60 second duration range. Upload status
also returns `source` with the accepted format, full-file SHA-256, byte count and
frozen admission limit. Status never returns private object references or grants.
Clients hash the original incrementally and verify this identity before resuming.

The hosted API accepts original MP4 and MOV files by default. Run the API migrations before starting the worker. The maximum is 300,000,000 bytes across up to 287 parts. The accepted size limit stays with the session through retries.

If the upload proxy bounds part indexes in its route, allow exactly 0–286 for
these 287-part sessions while preserving the existing method, origin, signature,
body-size and rate limits.

```dotenv
SHORTS_ORIGINAL_UPLOAD_MAX_BYTES=300000000
```

The API defaults to 300,000,000 decimal bytes. A lower configured value or a lower limit on a legacy contract takes precedence. The successor has no on-chain size limit. Uploads require the hosted media worker.
Clients may send `expectedFormat: "original-file-v1"` as a creation precondition;
a mismatch is rejected. A new original upload must
receive an original-format source confirmation before transferring any parts.

The API, rather than request JSON, assigns and persists `processingProfile` and
`acceptedMaxBytes`. Later limit changes affect new admissions only.
Resuming an accepted source verifies the saved bytes and hash and keeps its
format.
Existing hourly byte quotas and retained-source budgets are unchanged, so fewer
maximum-size originals fit into a given budget. This setting does not increase
capacity or authorize a larger on-chain file limit.

## Mainnet release selection

Set `AE_NETWORK_ID=ae_mainnet` and use the same `SHORTS_MAINNET_CONTRACT`
for each API and its own publisher.

| Environment | Contract | Storage |
| --- | --- | --- |
| Production | `ct_2ceQCHq7pmwh2hN5Z3Ko6oc1t4qt5iS6DP5ZeYyJFXXBNbTVmm` | Fresh, scoped to this contract |
| Development | `ct_pR7WYw4aBF83JdQ7VPGXgsiqecbYkpQKSAhCJWoyqRaDyayzA` | Retains the original namespace after import |

Use a separate service identity, secret and publisher journal per environment.
Both can use one media origin with routing by signed key ID. Leave the deployment
and artifact JSON overrides unset when selecting a bundled address. Omit the
selector on testnet.
