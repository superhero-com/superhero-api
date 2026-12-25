# Administrative Shorts visibility

The admin console uses the API's shared PostgreSQL database, as it does for post
moderation. `shorts_admin_content` is a read-only projection for listing and
inspecting videos, including hidden records. It omits private media references
and credentials. No database or Redis access is granted to the media server.

`shorts_admin_set_hidden(network, contract, id, hidden, reason, operator, revision)`
is the admin's only write surface. It locks the current content row, checks the
revision, updates `body.adminHidden`, increments the metadata revision and appends
`body.visibilityHistory`. Each entry records the reason, admin identity, database
login and database time. Repeating an already-applied target state succeeds without
another audit entry. Conflicting changes require a refresh. Existing review and
publication fields are preserved.

Hiding does not withdraw the on-chain video, delete its metadata, or initiate media
deletion. It restricts official publication, discovery and delivery. Restoring
requires current approval, a non-blocking visual scan (including matching evidence
for a human-reviewed flag), and no withdrawal. Restore never approves content or
changes the on-chain publication; all normal API checks still apply.

## Installation and privileges

Apply `ShortsAdminVisibility1796860800000` through the normal API migration path.
Deploy the API policy changes to **all API readers before enabling the admin UI**;
old API processes do not understand the visibility field. Then deploy the paired
admin release. No media-server migration or shared database access is required.

The migration grants the following permissions when `superhero_admin` already
exists. For a separately provisioned admin login, the database owner grants only:

```sql
GRANT SELECT ON shorts_admin_content TO superhero_admin;
GRANT EXECUTE ON FUNCTION
  shorts_admin_set_hidden(text,text,text,boolean,text,text,bigint)
  TO superhero_admin;
```

The role also needs its existing schema `USAGE`. Do not grant access to the
underlying `shorts_content` table or permission to modify review/safety fields.
The function has a fixed search path and no PUBLIC execution privilege. The
migration refuses rollback to avoid silently discarding restrictions or history.

## Propagation and playback limits

Public feed, following, window refresh, shared-detail and playback authorization
reads apply the shared visibility policy without an API response cache. The shared
detail route sends `Cache-Control: no-store`. Creator Studio and authorized
operator review retain the record. Public profile/search clients using these
catalogs inherit their filtering; this API has no separate public Shorts search
or profile-video endpoint.

The existing `shorts_updated` database notification refreshes connected catalogs.
Visibility changes also invalidate the lifecycle and streaming job generations,
so an old worker cannot acknowledge completion against the previous policy.

The media server checks the authenticated API catalog even for cached video bytes,
but its authorization cache has a fixed TTL: `STREAM_CATALOG_TTL_SECONDS`, normally
15 seconds, configurable from 0 to 30. Existing sessions may obtain bytes until
that cache entry expires. It never refreshes the TTL on a cache hit or serves stale
authorization after a failed refresh. Already buffered, downloaded, externally
cached or independently distributed IPFS/on-chain content cannot be recalled by
this admin action. Content retention and accounting records remain separate from
public visibility.
