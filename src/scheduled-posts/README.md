# Scheduled posts

Publishes a post at its time while its author is offline. The author signs the
post and pays its network fee when scheduling it. This server then sends
`post_without_tip_sig` from its own posting account, and the contract records
the author, not that account.

## Settings

The feature is off until both keys are set. `PROFILE_MEDIA_ENABLED` must be
`true`, because wallet sign-in and request limits are shared with it.

| Setting | Meaning |
| --- | --- |
| `SCHEDULED_POSTS_PRIVATE_KEY` | Posting account. Use an account only for this. The operator creates it and adds a starting balance. |
| `SCHEDULED_POSTS_ENCRYPTION_KEYS` | `id:key` pairs, comma separated, newest first. A key is 64 hex characters (`openssl rand -hex 32`). |
| `SCHEDULED_POSTS_MAX_EXTRA_AE` | How much more than the paid fee one post may cost when the gas price rose. Default `0.02`. |
| `SCHEDULED_POSTS_PAUSED` | `true` stops new scheduled posts and publishing. Payments are still recorded. |

To rotate the encryption key, put the new pair first and keep the old one until
no waiting post uses it (`signature_key_id`, `publish_tx_key_id`).

## Steps

1. `POST /scheduled-posts/quote` returns the exact fee, valid for 10 minutes,
   and a token for this browser. The fee is the simulated cost at the current
   gas price plus 25%.
2. `POST /:id/approve` with the post signature. Nobody has paid yet.
3. `POST /:id/approve` with the signature and the signed, unsent payment.
4. The browser sends the payment. If it cannot, the server sends the same one.
5. Two key blocks later the server checks sender, recipient, amount and the
   schedule id in the payload. Only then is the post `scheduled`.
6. At its time the server saves the transaction hash, then sends it.

States: `quoted`, `awaiting_payment`, `scheduled`, `publishing`, then one of
`published`, `cancelled`, `missed`, `failed`, `payment_failed`.

A post that cannot be sent within 60 minutes of its time is `missed`. A
`failure` of `low_balance` or `fee_too_high` says why a post is waiting.

## Payments

`scheduled_post_payments` has every confirmed payment that names a scheduled
post: who paid, how much, and what became of it.

- `held`: the post is waiting.
- `used`: the post was published.
- `undecided`: the post was cancelled, missed or failed, or the payment paid
  for no post (`problem` says why). Nothing is sent back automatically.

## Signatures

A post signature has no expiry, no nonce and no contract address. Whoever has
one can publish that text as its author early, late or twice, also after a
cancel. It also fits another split of the same characters between text and
media.

- Signatures and signed post transactions are stored with AES-256-GCM from
  `@noble/ciphers`, bound to the record and the author, and deleted when the
  post ends. They are never logged or returned.
- `scheduled_post_digests` remembers each scheduled text. A relayed copy that
  this server did not send is not indexed here.

The chain accepts such a copy anyway, and other apps can show it.
