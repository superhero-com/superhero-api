import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ArticleCovers } from './article-covers.service';
import { imageCleared, imageScreened, IMAGE_POLICY } from './image-screening';
import { ProfileMediaDatabase } from './profile-media-database.service';
import { ProfileMediaRemote, ImageJob } from './profile-media-remote.service';
import {
  mediaRole,
  imageCid,
  PROFILE_MEDIA_CONFIG,
  ProfileMediaConfig,
} from './profile-media.config';

/** Reserve catalog space before Shorts pins an image. Upload bytes stay on the worker. */
@Injectable()
export class ProfileMediaAssets {
  constructor(
    private readonly db: ProfileMediaDatabase,
    private readonly storage: ProfileMediaRemote,
    @Inject(PROFILE_MEDIA_CONFIG) readonly config: ProfileMediaConfig,
    private readonly covers: ArticleCovers,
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
        cleanup_blocks=NULL,cleanup_retry_at=NULL,deleted_at=NULL,screen_policy=NULL,screen_status=NULL,screen_after=NULL,screen_lease=NULL`,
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
    if (
      !asset ||
      asset.address !== address ||
      asset.role !== role ||
      asset.cleanup_requested_at ||
      asset.deleted_at
    )
      throw new ServiceUnavailableException('Image commitment mismatch');
    if (asset.ready) await this.storage.discard(prepared.cid, prepared.ticket);
    else await this.storage.pin(prepared.cid, prepared.ticket);
    // Preserve the scanner decision, including on duplicate uploads.
    const [saved] = await this.db.query(
      `UPDATE profile_media_assets SET ready=true, screen_policy=$3, screen_status=$5,
        screen_after=NULL,screen_lease=NULL WHERE scope=$1 AND cid=$2 AND files=$4::jsonb
        AND cleanup_requested_at IS NULL AND deleted_at IS NULL RETURNING cid`,
      [
        this.config.scope,
        prepared.cid,
        IMAGE_POLICY,
        JSON.stringify(prepared.files),
        prepared.status,
      ],
    );
    if (!saved.length)
      throw new ServiceUnavailableException('Image no longer available');
    return {
      cid: prepared.cid,
      role,
      bytes,
    };
  }

  /** A failed read or unavailable scanner leaves the lease to expire. Never
   * hold a catalog connection while the worker reads and classifies the files. */
  async screenNext() {
    const lease = randomUUID();
    const [asset] = await this.db.query(
      `WITH next AS (
        SELECT cid FROM profile_media_assets
        WHERE scope=$1 AND ready AND cleanup_requested_at IS NULL AND deleted_at IS NULL
          AND (screen_policy IS DISTINCT FROM $2 OR screen_status IS NULL)
          AND (screen_after IS NULL OR screen_after < now())
        ORDER BY screen_after NULLS FIRST, created_at DESC LIMIT 1 FOR UPDATE SKIP LOCKED
      ), claimed AS (
        UPDATE profile_media_assets a SET screen_after=now()+interval '2 minutes', screen_lease=$3
        FROM next WHERE a.scope=$1 AND a.cid=next.cid RETURNING a.cid, a.files
      ) SELECT * FROM claimed`,
      [this.config.scope, IMAGE_POLICY, lease],
    );
    if (!asset) return;
    const status = await this.storage.screen(asset.cid, asset.files);
    await this.db.query(
      `UPDATE profile_media_assets SET screen_policy=$4,screen_status=$5,screen_after=NULL,screen_lease=NULL
        WHERE scope=$1 AND cid=$2 AND screen_lease=$3 AND ready
          AND cleanup_requested_at IS NULL AND deleted_at IS NULL`,
      [this.config.scope, asset.cid, lease, IMAGE_POLICY, status],
    );
  }

  private async asset(cid: string) {
    if (!imageCid(cid)) throw new NotFoundException('Image not found');
    const rows = await this.db.query(
      'SELECT * FROM profile_media_assets WHERE scope=$1 AND cid=$2',
      [this.config.scope, cid],
    );
    return rows[0];
  }

  private async publicAsset(cid: string) {
    const asset = await this.asset(cid);
    // A local record always wins, including a tombstone or pending scan.
    if (!asset) {
      const cover = await this.covers.resolve(cid);
      if (cover) return cover;
      throw new NotFoundException('Image not found');
    }
    if (
      !asset.ready ||
      asset.cleanup_requested_at ||
      asset.deleted_at ||
      (asset.role !== 'post' && !asset.last_linked_at)
    )
      throw new NotFoundException('Image not found');
    return asset;
  }

  async visibility(cid: string) {
    const asset = await this.publicAsset(cid);
    if (!imageScreened(asset)) return { visibility: 'pending' };
    return { visibility: 'visible', nsfw: !imageCleared(asset) };
  }

  async image(cid: string, filename: string) {
    // Distinct public URLs keep older clients from embedding flagged media
    // as an ordinary image. Neither variant depends on the requester.
    const match = /^(nsfw-)?(image\.webp|thumb\.webp)$/.exec(filename);
    if (!match) throw new NotFoundException('Image not found');
    const [, prefix, name] = match;
    const asset = await this.publicAsset(cid);
    const nsfw = !imageCleared(asset);
    if (!imageScreened(asset) || Boolean(prefix) !== nsfw)
      throw new NotFoundException('Image not found');
    const file = asset.files.find((entry: any) => entry.name === name);
    if (!file) throw new NotFoundException('Image not found');
    return this.storage.location(cid, file, nsfw);
  }
}
