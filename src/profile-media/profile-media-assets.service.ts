import { PublishedImages } from './published-images.service';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ProfileMediaDatabase } from './profile-media-database.service';
import { ProfileMediaRemote, ImageJob } from './profile-media-remote.service';
import {
  mediaRole,
  imageCid,
  PROFILE_MEDIA_CONFIG,
  ProfileMediaConfig,
} from './profile-media.config';

/** Reserve catalog space before Shorts pins an image. No image bytes enter the API. */
@Injectable()
export class ProfileMediaAssets {
  constructor(
    private readonly db: ProfileMediaDatabase,
    private readonly storage: ProfileMediaRemote,
    @Inject(PROFILE_MEDIA_CONFIG) readonly config: ProfileMediaConfig,
    private readonly published: PublishedImages,
  ) {}
  async prepare(job: ImageJob) {
    const { address, role } = job;
    if (!mediaRole(role)) throw new BadRequestException('Invalid role');
    const prepared = await this.storage.prepare(job);
    const bytes = prepared.files.reduce((sum, file) => sum + file.bytes, 0);
    await this.db.transaction(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `profile-media-storage:${this.config.scope}`,
      ]);
      const existing = await db.query(
        'SELECT cid,cleanup_requested_at,deleted_at FROM profile_media_assets WHERE scope=$1 AND cid=$2 FOR UPDATE',
        [this.config.scope, prepared.cid],
      );
      if (existing[0]?.cleanup_requested_at && !existing[0].deleted_at)
        throw new ServiceUnavailableException(
          'This image is being cleaned up. Try again shortly.',
        );
      if (existing.length && !existing[0].deleted_at) return;
      const used = await db.query(
        'SELECT coalesce(sum(bytes),0)::text AS bytes FROM profile_media_assets WHERE scope=$1 AND deleted_at IS NULL',
        [this.config.scope],
      );
      if (Number(used[0].bytes) + bytes > this.config.maxStoredBytes)
        throw new ServiceUnavailableException(
          'Profile image storage is full. Please try again later.',
        );
      await db.query(
        `INSERT INTO profile_media_assets(scope,cid,address,role,files,bytes) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(scope,cid) DO UPDATE SET files=EXCLUDED.files,bytes=EXCLUDED.bytes,ready=false,
        created_at=now(),last_linked_at=NULL,replaced_at=NULL,cleanup_requested_at=NULL,
        cleanup_blocks=NULL,cleanup_retry_at=NULL,deleted_at=NULL`,
        [
          this.config.scope,
          prepared.cid,
          address,
          role,
          JSON.stringify(prepared.files),
          bytes,
        ],
      );
    });
    const asset = await this.asset(prepared.cid);
    if (!asset) throw new NotFoundException('Image not found');
    if (
      asset.address !== address ||
      asset.role !== role ||
      asset.cleanup_requested_at ||
      asset.deleted_at
    )
      throw new ServiceUnavailableException('Image commitment mismatch');
    if (asset.ready) await this.storage.discard(prepared.cid, prepared.ticket);
    else {
      await this.storage.pin(prepared.cid, prepared.ticket);
      await this.db.query(
        'UPDATE profile_media_assets SET ready=true WHERE scope=$1 AND cid=$2 AND cleanup_requested_at IS NULL AND deleted_at IS NULL',
        [this.config.scope, prepared.cid],
      );
    }
    return {
      cid: prepared.cid,
      role,
      bytes,
    };
  }

  private async asset(cid: string) {
    if (!imageCid(cid)) throw new NotFoundException('Image not found');
    const rows = await this.db.query(
      'SELECT * FROM profile_media_assets WHERE scope=$1 AND cid=$2',
      [this.config.scope, cid],
    );
    return rows[0];
  }

  async image(cid: string, name: string) {
    if (!['image.webp', 'thumb.webp'].includes(name))
      throw new NotFoundException('Image not found');
    const asset = await this.asset(cid);
    // A local row, including a tombstone or unfinished upload, always wins.
    if (
      asset &&
      (!asset.ready ||
        asset.deleted_at ||
        asset.cleanup_requested_at ||
        (asset.role !== 'post' && !asset.last_linked_at))
    )
      throw new NotFoundException('Image not found');
    const entry = asset ?? (await this.published.recover(cid));
    const file = entry?.files.find((item: any) => item.name === name);
    if (!file) throw new NotFoundException('Image not found');
    return this.storage.location(cid, file);
  }
}
