# Playback preparation

The hosted API keeps playback-preparation jobs in PostgreSQL. The streaming
service fetches approved media and prepares HLS; the API sends only the video ID.
Wallet credentials and video bytes never pass through this dispatch request.

```mermaid
flowchart LR
  Publish[Save published content] --> TX[PostgreSQL transaction]
  TX --> Content[Shorts content]
  TX --> Job[Playback job]
  Job --> API[API dispatcher]
  API -->|Authenticated prepare request with video ID| Stream[Streaming service]
  Stream -->|Check current eligibility| Catalog[API catalog]
  Stream --> IPFS[Approved IPFS media]
```

## Configuration

Apply all API migrations, including `1791763200001-ShortsMediaIngestion` and
`1791763209001-ShortsPublishingAndCatalog`, before starting the hosted API. Its database role needs SELECT, INSERT, UPDATE and DELETE on
`shorts_stream_jobs`, in addition to its existing content/runtime permissions.
Publication also writes this table through a security-invoker trigger, so a trusted
content-import or repair identity needs the corresponding outbox permissions.
The media worker communicates through signed API requests; it receives no API
database login or table grants.

- `SHORTS_SERVICE_URL`: unified media-service origin. HTTPS is
  required outside loopback development; the ingress routes authenticated internal
  preparation requests separately from public playback.
- `SHORTS_SERVICE_SECRET` and `SHORTS_SERVICE_ENVIRONMENT`: shared runtime service
  authority. Requests bind method, target, body, environment, timestamp and nonce;
  the streaming receiver rejects replayed or expired requests.


Configuring `SHORTS_SERVICE_URL` enables the streaming origin's prepared-file
verification endpoint for HLS readback. The API authenticates a fresh readback
receipt for the exact delivery generation and file index before recording the
acknowledgement. A failed verification leaves the job eligible for retry.
Only local configurations without a media origin use direct IPFS readback.

An unset preparation endpoint leaves jobs pending without sending requests.
Hosted startup still verifies the deployment identity and shared table. The
loopback-only local demo uses its existing SQLite outbox.

## Delivery and recovery

Saving publication and scheduling its job commit together. The publication trigger enqueues work for each new post.
Playback-affecting changes invalidate an earlier delivery claim; unrelated title,
view or report updates do not restart preparation. Withdrawal removes its job.
The dispatcher and streaming catalog independently check current content policy;
a queued job is never an approval or permission to serve media.

Dispatchers claim one due job at a time using a 30-second database lease and
`SKIP LOCKED`. Each pass handles at most 20 jobs. Each attempt has a 30-second work
deadline covering claim acquisition, credential loading, both eligibility reads
and HTTP; it never starts new work after local lease expiry. HTTP requests also
time out after 10 seconds. A 202 response schedules another check after 15 seconds; 200 records
preparation as ready. Failures retry with exponential delay capped at five minutes.
Database outages leave work pending. Shutdown aborts active requests; abandoned
claims are recoverable after lease expiry. An expired attempt cannot acknowledge a
late response as ready. Started SQL drains under its separate database deadlines;
the work deadline is not an instantaneous process-exit guarantee.

Completion requires the current generation, token and unexpired database lease,
checked after acquiring the row lock. A stale dispatcher cannot mark newer work
ready or delete it. Delivery is **at least once**: if a process dies after the
streaming service accepts its request, another dispatcher may repeat it. The
streaming endpoint must keep prepare-by-ID idempotent. “Ready” records preparation
acknowledgement, not a permanent guarantee of remote storage health.

Take this table in the same database backup as content. Stop hosted dispatchers
before schema rollback. Rollback removes jobs but preserves content; reapplying
rebuilds pending jobs from published content and can repeat prepare requests.
Do not run an older API with a stale local snapshot after shared operation begins.
The hosted API no longer reads local private files or signs publications. Retain
its single-instance deployment limit until distributed ingress limits and measured
capacity permit scaling. Shared outboxes alone do not close those requirements.

The streaming outbox suite requires a disposable loopback PostgreSQL database
in `SHORTS_TEST_PG_URL`. It tests independent connections, transaction rollback,
policy changes during IO, expired leases, actual dispatcher process termination,
shutdown, and schema rollback/reapply. It does not call a deployed streaming
service or certify end-to-end HLS availability.
