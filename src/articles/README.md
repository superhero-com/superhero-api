# Articles

Articles are IPFS documents anchored by Tipping posts; this module stores nothing of its own. See [ARTICLES-ONCHAIN.md](../../ARTICLES-ONCHAIN.md) for the format, the endpoints and how the web client publishes.

## Reading covers across catalogs

If the local image catalog has no entry, the API checks the latest visible article and its verified document. On a shared media host the signed `article-cover` operation checks the original pin receipt, uploader, network, contract and both WebP hashes. The host retains ownership of the pin in the uploading environment. No upload record or deletion rights are copied.

Apply the article cover index migration and update the image worker before enabling these reads on the API. The image status endpoint returns `pending` while screening runs. Cleared covers use ordinary delivery. Flagged covers have public NSFW variants. Clients decide whether to display them. Local catalog entries, including pending scans and deletion records, take precedence.
