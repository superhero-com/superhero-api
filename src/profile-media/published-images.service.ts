import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { LRUCache } from 'lru-cache';
import { imageReference, profileImageCid } from './image-reference';
import { ProfileMediaChain } from './profile-media-chain.service';
import {
  imageAddress,
  imageCid,
  mediaRole,
  MediaRole,
  PROFILE_MEDIA_CONFIG,
  ProfileMediaConfig,
} from './profile-media.config';
import { ProfileMediaDatabase } from './profile-media-database.service';

export interface PublicFile {
  name: 'image.webp' | 'thumb.webp';
  bytes: number;
  sha256: string;
}
interface PublishedImage {
  cid: string;
  address: string;
  role: MediaRole;
  files: PublicFile[];
}

const source = 'https://api.dev.superhero.chat/profile-images';
const destination = 'https://api.superhero.com/profile-images';
const maxMetadata = 2048;

// Both APIs sign delivery tickets for the same content-addressed store. Only
// the uploading worker owns the pin and can authorize its eventual deletion.
@Injectable()
export class PublishedImages {
  private readonly cache = new LRUCache<string, PublishedImage | false>({
    max: 1024,
  });
  private readonly pending = new Map<
    string,
    Promise<PublishedImage | undefined>
  >();

  constructor(
    private readonly db: ProfileMediaDatabase,
    private readonly chain: ProfileMediaChain,
    @Inject(PROFILE_MEDIA_CONFIG) private readonly config: ProfileMediaConfig,
  ) {}

  private parse(cid: string, value: unknown): PublishedImage | undefined {
    if (!value || typeof value !== 'object') return;
    const row = value as Partial<PublishedImage>;
    if (
      row.cid !== cid ||
      !imageAddress(row.address) ||
      !mediaRole(row.role) ||
      !Array.isArray(row.files)
    )
      return;
    const files: PublicFile[] = [];
    for (const name of ['image.webp', 'thumb.webp'] as const) {
      const file = row.files.find((f) => f?.name === name);
      if (
        !file ||
        !Number.isSafeInteger(file.bytes) ||
        file.bytes <= 0 ||
        file.bytes > (name === 'image.webp' ? 3145728 : 49152) ||
        typeof file.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(file.sha256)
      )
        return;
      files.push({ name, bytes: file.bytes, sha256: file.sha256 });
    }
    if (files[0].bytes + files[1].bytes > 3145728) return;
    return { cid, address: row.address, role: row.role, files };
  }

  private async published({ address, cid, role }: PublishedImage) {
    if (role !== 'post') {
      const links = await this.chain.links(address);
      return profileImageCid(links[role]) === cid;
    }
    // Retaining an upload precedes the wallet signature. A retained upload
    // alone, or another account quoting its CID, is not proof of publication.
    const [post] = await this.db.query(
      `SELECT 1 FROM posts WHERE sender_address=$1 AND NOT is_hidden
       AND media::jsonb @> jsonb_build_array($2::text) LIMIT 1`,
      [address, imageReference(cid)],
    );
    return !!post;
  }

  /** Only describe locally owned, currently public images. Never forward lookups. */
  async describe(cid: string) {
    const missing = () => new NotFoundException('Image not found');
    if (
      !this.config.enabled ||
      this.config.network !== 'ae_mainnet' ||
      this.config.origin !== 'https://dev.superhero.chat' ||
      this.config.publicUrl !== source ||
      !imageCid(cid)
    )
      throw missing();
    const [row] = await this.db.query(
      `SELECT cid,address,role,files FROM profile_media_assets
       WHERE scope=$1 AND cid=$2 AND ready AND last_linked_at IS NOT NULL
       AND replaced_at IS NULL AND cleanup_requested_at IS NULL AND deleted_at IS NULL`,
      [this.config.scope, cid],
    );
    const image = this.parse(cid, row);
    if (!image || !(await this.published(image))) throw missing();
    return {
      network: this.config.network,
      contract: this.config.contract,
      ...image,
    };
  }

  // Never let a request choose a host, forward a cookie, or follow a redirect.
  private async lookup(cid: string) {
    const response = await fetch(`${source}/published/${cid}`, {
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(3000),
    });
    if (
      response.status !== 200 ||
      !response.body ||
      !response.headers.get('content-type')?.startsWith('application/json')
    ) {
      await response.body?.cancel();
      return;
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxMetadata) {
          await reader.cancel();
          return;
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (
      data?.network !== this.config.network ||
      data?.contract !== this.config.contract ||
      !Array.isArray(data.files) ||
      data.files.length !== 2
    )
      return;
    return this.parse(cid, data);
  }

  // Register read-only references separately from uploads so a mirror can
  // neither claim, reattach nor delete an original. Never cache delivery URLs.
  private async metadata(cid: string): Promise<PublishedImage | undefined> {
    if (
      !this.config.enabled ||
      this.config.network !== 'ae_mainnet' ||
      this.config.origin !== 'https://superhero.com' ||
      this.config.publicUrl !== destination ||
      !imageCid(cid)
    )
      return;
    const cached = this.cache.get(cid);
    if (cached !== undefined) return cached || undefined;
    const current = this.pending.get(cid);
    if (current) return current;
    if (this.pending.size >= 8) return;
    const pending = this.lookup(cid)
      .catch(() => undefined)
      .then((image) => {
        this.cache.set(cid, image || false, { ttl: image ? 60000 : 5000 });
        return image;
      })
      .finally(() => this.pending.delete(cid));
    this.pending.set(cid, pending);
    return pending;
  }

  async recover(cid: string) {
    const image = await this.metadata(cid);
    // A cache hit must not override moderation or a profile unlink here.
    if (image && (await this.published(image).catch(() => false))) return image;
  }
}
