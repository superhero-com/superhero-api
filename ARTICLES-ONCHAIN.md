CONTRACT-READY

# Articles on chain and IPFS

An article is an IPFS document plus a Tipping post that carries its reference. The API keeps no article tables: lists come from the posts index the chain indexer already fills, and bodies come from IPFS. Drafts stay in the browser.

## Pieces

| Piece                   | Where                                                                           | Format                                                           |
| ----------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Document                | IPFS directory, pinned by the media host (or a configured IPFS node, see below) | `article.md` (the Markdown body) + `manifest.json`               |
| Reference               | Tipping post `media[0]`                                                         | `ipfs:superhero:articles:<cid>` (CIDv1 `bafy…` of the directory) |
| Images (cover + inline) | profile media, role `post`                                                      | `ipfs:superhero:images:<cid>` (`-preview` for the thumbnail)     |
| Article id              | the Tipping post id of the first version                                        | `<n>_v3`                                                         |

`manifest.json` (keys in this order, compact JSON):

```json
{"version":1,"kind":"superhero-article","network":"ae_mainnet","owner":"ak_…","title":"…","language":"en"|null,"cover":"ipfs:superhero:images:<cid>"|null,"images":["<cid>",…],"body":{"name":"article.md","bytes":1234,"sha256":"<hex>"},"supersedes":"<n>_v3"|null}
```

`images` lists every image CID the Markdown and the cover use, so one article CID commits the text and its images together. The CID is computed like Shorts packages (`wrap-with-directory`, CIDv1, raw leaves, 256 KiB chunks), so the API recomputes it from the bytes on every read and rejects a mismatch. It ignores any other field in the manifest.

## Writing (client)

1. Sign in to profile media with `purpose: "post"` (`POST /api/profile-media/auth/challenge`, `/auth/verify`). No separate articles sign-in.
2. Upload each image with the existing direct upload flow, `role: "post"`, and wait for `ready` + `cid`.
3. In the Markdown, images must be `![alt](ipfs:superhero:images:<cid>)` (or `-preview`). Any other image source is rejected. Links stay ordinary `http(s)` links.
4. `POST /api/articles/documents` with `Authorization: Bearer <profile-media token>`:

   ```json
   {"title":"…","body":"…markdown…","cover":"ipfs:superhero:images:<cid>"|null,"language":"en"|null,"supersedes":"<n>_v3"|null}
   ```

   The API checks that every image belongs to the signed-in wallet and is ready, pins the document, then rechecks and retains the images before returning the post. If pinning fails, unused images remain eligible for cleanup. The response contains the following fields.

   ```json
   {
     "cid": "bafy…",
     "reference": "ipfs:superhero:articles:bafy…",
     "content": "<title>\n\n<excerpt>",
     "media": [
       "ipfs:superhero:articles:bafy…",
       "ipfs:superhero:images:<cover cid>",
       "article-edit:<n>_v3"
     ]
   }
   ```

   `media` holds only the entries that apply (cover and `article-edit:` are optional). `503` means the media host is unavailable or too many articles are being published, and `429` that a limit is reached (see [Storage](#storage)): keep the draft and retry later.

5. Send the post from the writer's wallet: Tipping v3 `post_without_tip(content, media)` with exactly the returned `content` and `media`. The post id it returns is the article id (`/articles/<n>_v3`).

Edit: repeat 2–5 with `supersedes` set to the article id. The new post carries `article-edit:<article id>`; readers show the newest version by the same writer. An `article-edit` from another wallet is ignored, since anyone can post one straight to the contract. `POST /documents` answers `400` when `supersedes` is another wallet's article or is itself an edit, and `409` when it is not indexed yet: retry shortly.

Feeds (`/api/feed`, `/api/posts`, `/api/posts/popular`) leave edit posts out, so comments and tips stay on the first version. Searches (`/api/posts?search=`, `/api/search`) look through every version and return the first one, never a post marked as an edit, even one from another wallet. `/api/posts?topic=` and `?topics=` go by the newest version's hashtags. `/api/posts/:id` still opens an edit.

Every post that carries an article has `article`: the newest version's `id` (always the first post), `reference`, `title`, `excerpt`, `cover`, `published_at`, `updated_at` and `edited`. It is `null` on a post that names a document but is no version of an article, such as an edit from another wallet. `content` and `media` stay what the writer signed in that post; `trend_mentions` covers both `content` and the newest version.

Delete/hide: the post and the document are permanent. Moderation hides the post in the index (`posts.is_hidden`), which hides the article.

## Reading

- `GET /api/articles?author=ak_…&limit=20&cursor=…` lists published articles newest first, from the posts index only (no IPFS round-trip):

  ```json
  {"items":[{"id":"123_v3","post_id":"123_v3","cid":"bafy…","reference":"ipfs:superhero:articles:bafy…","title":"…","excerpt":"…","cover":"ipfs:superhero:images:<cid>"|null,"author_address":"ak_…","author_name":"…"|null,"published_at":"ISO","updated_at":"ISO","edited":false}],"next_cursor":"…"|null}
  ```

  `title`/`excerpt` come from the post text, `cover` from the post media; an edit replaces them.

- `GET /api/articles/:id` returns the list fields plus `body`, `language`, `images` and `manifest`, read from IPFS through the media host and verified against the CID. `:id` may be the article id or any of its edit post ids. `404` for unknown, hidden or inconsistent documents (including a different network, owner, title, cover or edit target) and `503` if IPFS is unavailable or too many articles are loading. After a failed read the API waits 3 times as long as the read took before it asks IPFS for that document again, so a read that failed at once can be retried at once and one that hung for 20 seconds after a minute.
- `GET /api/articles/:id/summary` returns only the list fields, from the posts index. Use it where waiting for IPFS is not acceptable, such as link previews.
- `GET /api/articles/config` returns `{"enabled":bool,"network":"…","references":{"article":"ipfs:superhero:articles:","image":"ipfs:superhero:images:"},"maxBodyBytes":100000,"maxImages":20}`. When `enabled` is false, keep drafts local and do not publish.

The feed indexer now keeps `ipfs:superhero:articles:<cid>` and `article-edit:<n>_v3` media entries on posts, so the API can add `article` to the post and a feed can draw its card from that.

## Reels vs articles on IPFS

|                 | Reels (Shorts video)                                             | Articles                                                                                                                 |
| --------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Client upload   | Encrypted direct S3 parts (`direct-s3-v1`), then publish request | Images: same encrypted direct parts via profile media; text: one JSON request (≤ 100 KB) to the API                      |
| Who pins        | Shorts transfer service on the media host, after review          | Images: profile image worker on the media host. Document: media host, asked by the API over the signed Shorts connection |
| CID / reference | Original + asset package CIDs in the Shorts contract record      | `ipfs:superhero:articles:<cid>` directory (`article.md` + `manifest.json`); images `ipfs:superhero:images:<cid>`         |
| Chain anchor    | Shorts contract `publish` (operator-signed, sponsored)           | Tipping v3 `post_without_tip` signed by the writer (normal post fee)                                                     |
| API database    | Shorts catalog, publication journal, upload sessions             | Nothing article-specific: the existing posts index (`posts.media`) and image catalog rows                                |
| Retention       | Retention holds; automatic deletion disabled                     | Images retained once attached (never cleaned after linking); documents are never unpinned                                |

## Why the Tipping contract

- It is deployed on mainnet and testnet and already indexed into `posts` (with tips, replies, trending and moderation), so no contract deploy, no new indexer and no new table.
- The writer signs and pays a normal post fee. The Shorts contract only accepts operator-signed `publish` calls for video records, and a new Articles contract would need a mainnet deploy, a new indexer and sponsorship.
- Later audio or music items fit the same way: a new `ipfs:superhero:<kind>:<cid>` media entry on a post.

## Storage

The API pins and reads documents in one of two ways; with neither, `config.enabled` is `false`, `POST /documents` answers `503` and `GET /:id` answers `503` (lists still work). The API boots either way; no new required env var.

1. **Media host (default, no new secret; used on develop).** Over the signed Shorts service connection (`SHORTS_SERVICE_URL`/`SECRET`/`ENVIRONMENT`), `POST /internal/media/articles/v1` with `version: 1`, `network`, `storageContract`, `operation`. Every reply carries `version: 1` too:
   - `health` → `{ready:true}`
   - `pin` `{owner, files:[{name:"article.md",bytes,sha256,data:<base64>},{name:"manifest.json",bytes,sha256,data:<base64>}]}`: add with the Shorts import options, pin, record the owner → `{cid, verified:true}`
   - `read` `{cid}` → `{files:[{name,data:<base64>}…]}` (both files, ≤ 128 KiB total)

   An environment can use it once its media host has this route and the API has these variables and a storage contract (`PROFILE_MEDIA_STORAGE_CONTRACT`, or `PROFILE_MEDIA_CONTRACT` when that is empty).

2. **Direct Kubo RPC (`ARTICLES_IPFS_API` + `ARTICLES_IPFS_TOKEN`).** The API adds and pins the two files itself. It needs its own secret, and the deploy workflow deliberately keeps IPFS credentials off the API host, so it is a fallback, not the default.

Either way the API recomputes the CID from the bytes and refuses a pin reply or a read that does not match. It also reads at most 4 documents and pins at most 2 at once. The limits are set for the media host, where both share 8 connections with image and video uploads.

Publishing also needs profile images to be on, because writers sign in and upload their images through them: `PROFILE_MEDIA_ENABLED=true`, `PROFILE_MEDIA_CONTRACT` and `PROFILE_MEDIA_PROVIDER_KEY` (see [profile media](src/profile-media/README.md)). Without them `POST /documents` answers `503`. `config.enabled` shows whether an environment can publish.

Documents are never unpinned, so new ones are limited: 30 an hour and 40 a UTC day per wallet, 1,000 a UTC day for all wallets together.
