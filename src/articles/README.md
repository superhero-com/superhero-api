# Articles API

Long-form Markdown posts written in the web editor (`src/features/articles` in superhero). Articles are stored here; the feed post that announces one lives on chain and is linked through `post_id`.

## Writing

1. `POST /api/articles/auth/challenge` with `{address}`, then sign the returned message and `POST /api/articles/auth/verify` with `{id, signature}`. The challenge is single-use and lasts 5 minutes; the bearer session lasts 30 minutes. `POST /api/articles/auth/logout` revokes it.
2. `POST /api/articles` creates a draft (`body` may be empty) or publishes. `PATCH /api/articles/:id` changes only the fields it sends; `cover_url` and `language` accept `null` to clear. `DELETE` removes the article; its sharing post stays on chain.
3. A cover is the writer's own post image, uploaded through profile media with `role: post`; don't send it to `/attachments`. Saving a new cover checks that the image is ready and keeps it for as long as an article uses it. A replaced, removed or never-saved cover is cleaned up like any unused upload, a day after it was uploaded. If it is already gone, the API answers `400` with `error: "cover_unavailable"`; upload it again. Re-sending the saved cover is not checked again.
4. After publishing, the editor posts `<title>\n\n<origin>/articles/<id>` from the writer's wallet and sends its id as `PATCH {post_id}`. The API accepts it only for a published article with no other post, and only if the indexed post was sent by the writer and links to the article on a sign-in origin. Until the indexer has stored the post, the API answers `409` with `error: "post_not_indexed"` and `retryAfter` in seconds. Retry the same `post_id`; do not create another post. Sending the linked id again is a no-op.

Drafts and hidden articles are visible only to their writer. `GET /api/articles` lists published articles, newest first, without bodies; pass `next_cursor` back as `cursor` for the next page. With the bearer token, `GET /api/articles?status=draft` lists the writer's own drafts the same way, last edited first; the writer comes from the session, and an `author` naming anyone else is refused. Draft lists, and single articles read with the bearer token, are sent `Cache-Control: private, no-store`. Published lists never read the token, so they are public and the same for everyone.

## Configuration

The sign-in origin defaults to this deployment's website: `https://superhero.com` and `https://www.superhero.com` on production mainnet, `https://dev.superhero.chat` with `SHORTS_SERVICE_ENVIRONMENT=mainnet-development`, and `https://superhero.stream` on testnet. `ARTICLES_WEB_ORIGINS` replaces it with a comma list, for example a local web app. Covers must be profile images, `<api origin>/profile-images/images/<cid>/image.webp` or `thumb.webp`, where the API origin follows profile media's deployment default or `SUPERHERO_API_URL`. New covers need profile media enabled on this deployment (`PROFILE_MEDIA_ENABLED`, `PROFILE_MEDIA_CONTRACT`), because the API checks them against its image catalog. If profile media turned itself off at startup (a failed provider or schema check), a new cover gets a retryable `503` until the API restarts. Articles without covers, and saves that keep or remove the cover, work either way.

## Moderation

There is no moderation endpoint. To hide an article, run on the deployment's database:

```sql
UPDATE articles SET status = 'hidden' WHERE id = '<article id>';
```

A hidden article disappears from reads and lists at once, and its writer can no longer edit it; an edit in flight when it is hidden fails rather than restoring it. Its sharing post is on chain and is moderated separately. To restore a previously published article, set `status = 'published'`; the original `published_at` is kept.

## Rolling back

An API from before the `ArticleCovers1797926400000` migration ignores `article_covers`, so its first cleanup run queues for deletion every cover in use that was uploaded more than a day ago. Before it starts, pin those covers the way `/attachments` used to, whether or not you revert the migration:

1. Restore the previous web app, which pins covers through `/attachments`.
2. Stop this API. That stops article saves and its image cleanup; let in-flight requests finish first.
3. Run the SQL below (reverting the migration runs it too). Run it again: it must report `UPDATE 0`.
4. Start the previous API once tabs still running the newer web app have reloaded. A cover saved from one of those is not pinned.

```sql
UPDATE profile_media_assets AS m SET last_linked_at = now()
 WHERE m.last_linked_at IS NULL AND m.role = 'post' AND m.ready
   AND m.cleanup_requested_at IS NULL AND m.deleted_at IS NULL
   AND EXISTS (SELECT 1 FROM article_covers c JOIN articles a ON a.id = c.article_id
                WHERE c.scope = m.scope AND c.cid = m.cid AND a.author_address = m.address);
```

Pinned covers are kept until someone removes them by hand; nothing unpins them automatically.
