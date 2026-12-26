import { Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { LRUCache } from 'lru-cache';
import { coverCandidates } from '../articles/article-reference';
import { ArticlesReader } from '../articles/articles-reader.service';
import { imageReference } from './image-reference';
import { ProfileMediaDatabase } from './profile-media-database.service';
import { ProfileMediaRemote } from './profile-media-remote.service';

type Cover = Awaited<ReturnType<ProfileMediaRemote['articleCover']>> & {
  articleId: string;
};
const pending = { screen_policy: null, screen_status: null, files: [] };

/** Published covers can belong to another uploader on the same media host.
 * Cache only immutable descriptors and screening decisions. Never create a
 * local upload, pin, claim, cleanup record, viewing session or delivery URL. */
@Injectable()
export class ArticleCovers implements OnModuleDestroy {
  private readonly cache = new LRUCache<string, Cover | 'retry' | 'missing'>({
    max: 1024,
  });
  private readonly queue = new Map<string, string[]>();
  private active?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly db: ProfileMediaDatabase,
    private readonly articles: ArticlesReader,
    private readonly remote: ProfileMediaRemote,
  ) {}

  async resolve(cid: string) {
    const cached = this.cache.get(cid);
    if (cached === 'missing') return;
    if (cached === 'retry' || this.queue.has(cid)) return pending;
    if (cached) {
      // Hiding or editing the article must take effect even on a cache hit.
      if ((await this.author(cached.articleId, cid)) === cached.address)
        return cached;
      this.cache.delete(cid);
    }
    const rows: { id: string }[] = await this.db.query(coverCandidates, [
      imageReference(cid),
    ]);
    if (!rows.length) return;
    if (
      !this.stopped &&
      this.queue.size < 32 &&
      !this.queue.has(cid) &&
      !this.cache.has(cid)
    ) {
      this.queue.set(
        cid,
        rows.map((row) => row.id),
      );
      this.active ??= this.drain();
    }
    return pending;
  }

  private async author(id: string, cid: string) {
    try {
      // get() verifies the latest visible version against the IPFS document,
      // including the author's address, cover, title and superseded post.
      const article = await this.articles.get(id);
      if (article.cover === imageReference(cid)) return article.author_address;
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
    }
  }

  // Share one background screening lane across a page of covers. The client
  // already polls pending images. Outages never count as clearance.
  private async drain() {
    for (const [cid, ids] of this.queue) {
      try {
        const authors = new Map<string, string>();
        let unavailable = false;
        for (const id of ids) {
          // A second post may quote a valid cover alongside an unavailable
          // article document. Only verified publications can contribute.
          try {
            const address = await this.author(id, cid);
            if (address) authors.set(address, id);
          } catch {
            unavailable = true;
          }
        }
        if (!authors.size) {
          this.cache.set(cid, unavailable ? 'retry' : 'missing', {
            ttl: 10000,
          });
          continue;
        }
        const cover = await this.remote.articleCover(cid, [...authors.keys()]);
        this.cache.set(
          cid,
          { ...cover, articleId: authors.get(cover.address)! },
          { ttl: 3600000 },
        );
      } catch {
        this.cache.set(cid, 'retry', { ttl: 5000 });
      } finally {
        this.queue.delete(cid);
      }
    }
    this.active = undefined;
  }

  async onModuleDestroy() {
    this.stopped = true;
    this.queue.clear();
    await this.active;
  }
}
