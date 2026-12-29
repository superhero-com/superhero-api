import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { verifyAeAddressSignature } from '../profile/services/profile-signature.util';
import { ProfileMediaDatabase } from './profile-media-database.service';
import {
  imageAddress,
  PROFILE_MEDIA_CONFIG,
  profileMediaOrigin,
  ProfileMediaConfig,
} from './profile-media.config';

// Only the authenticated browser session expires. The preference has no TTL.
export const VIEWER_SESSION_MS = 7 * 24 * 60 * 60 * 1000;

/** Sign-ins that must not work in place of an image upload session. */
type SeparatePurpose = 'nsfw' | 'schedule';
const purposePrefix = (purpose?: string) =>
  purpose === 'nsfw' ? 'settings:' : purpose === 'schedule' ? 'schedule:' : '';

@Injectable()
export class ProfileMediaAuth {
  constructor(
    private readonly db: ProfileMediaDatabase,
    @Inject(PROFILE_MEDIA_CONFIG) readonly config: ProfileMediaConfig,
  ) {}
  hash(value: string) {
    return createHash('sha256').update(value).digest('hex');
  }
  async rate(key: string, limit: number, seconds: number) {
    const rows = await this.db.query(
      `INSERT INTO profile_media_rates(scope,key,bucket,count,expires_at)
      VALUES($1,$2,floor(extract(epoch FROM now())/$3),1,now()+make_interval(secs=>$3))
      ON CONFLICT(scope,key,bucket) DO UPDATE SET count=profile_media_rates.count+1
      WHERE profile_media_rates.count<$4 RETURNING count`,
      [this.config.scope, this.hash(key), seconds, limit],
    );
    if (!rows.length)
      throw new HttpException(
        {
          message: 'Too many requests. Try again later.',
          retryAfter: seconds,
        },
        429,
      );
  }
  async challenge(
    address: string,
    purpose?: 'post' | SeparatePurpose,
    requestOrigin?: string,
  ) {
    if (!imageAddress(address))
      throw new BadRequestException('Invalid wallet address');
    await this.rate(`challenge:${address}`, 10, 300);
    const id = randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 300000;
    const viewing = purpose === 'nsfw';
    const scheduling = purpose === 'schedule';
    const title = viewing
      ? 'Superhero content settings'
      : scheduling
        ? 'Superhero scheduled posts'
        : purpose === 'post'
          ? 'Superhero post images'
          : 'Superhero profile images';
    const action =
      purpose === 'post'
        ? 'Publishing a post requires a separate signature.'
        : 'Changing your avatar or cover requires a separate signature.';
    const permission = viewing
      ? 'Sign in to view and change your NSFW setting for images and Shorts. Your choice is saved until you change it. This grants no upload or spending permission.'
      : scheduling
        ? 'View, change and cancel your scheduled posts for 30 minutes.'
        : `Allow image uploads for 30 minutes. ${action}`;
    const message = `${title}\nOrigin: ${profileMediaOrigin(this.config, requestOrigin)}\nNetwork: ${this.config.network}\nContract: ${this.config.contract}\nAddress: ${address}\nNonce: ${id}\nExpires: ${new Date(expiresAt).toISOString()}\n${permission} No tokens are transferred.`;
    await this.db.query(
      `INSERT INTO profile_media_auth(scope,id,address,kind,message,expires_at)
      VALUES($1,$2,$3,'challenge',$4,$5)`,
      [
        this.config.scope,
        purposePrefix(purpose) + id,
        address,
        message,
        new Date(expiresAt),
      ],
    );
    return { id, message, expiresAt };
  }
  async verify(
    id: string,
    signature: string,
    purpose?: SeparatePurpose,
    origin?: string,
  ) {
    if (
      typeof id !== 'string' ||
      !/^[a-f0-9]{48}$/.test(id) ||
      typeof signature !== 'string' ||
      signature.length > 256
    )
      throw new UnauthorizedException('Invalid or expired wallet signature');
    const rows = await this.db.query(
      `DELETE FROM profile_media_auth WHERE scope=$1 AND id=$2
      AND kind='challenge' RETURNING *`,
      [this.config.scope, purposePrefix(purpose) + id],
    );
    const row = Array.isArray(rows[0]) ? rows[0][0] : rows[0];
    if (
      !row ||
      (purpose === 'nsfw' &&
        (!origin || row.message.split('\n')[1] !== 'Origin: ' + origin)) ||
      new Date(row.expires_at).getTime() <= Date.now() ||
      !verifyAeAddressSignature(row.address, row.message, signature)
    )
      throw new UnauthorizedException('Invalid or expired wallet signature');
    const viewerKey =
      purpose === 'nsfw' ? randomBytes(32).toString('hex') : undefined;
    const token = viewerKey
      ? this.viewerToken(viewerKey, origin!)
      : randomBytes(32).toString('hex');
    const expiresAt = Date.now() + (viewerKey ? VIEWER_SESSION_MS : 1800000);
    await this.db.query(
      `INSERT INTO profile_media_auth(scope,id,address,kind,expires_at)
      VALUES($1,$2,$3,'session',$4)`,
      [
        this.config.scope,
        purposePrefix(purpose) + this.hash(token),
        row.address,
        new Date(expiresAt),
      ],
    );
    return {
      token,
      address: row.address,
      expiresAt,
      viewerKey,
    };
  }
  async authenticate(header?: string, purpose?: 'schedule'): Promise<string> {
    if (typeof header !== 'string' || !/^Bearer [a-f0-9]{64}$/.test(header))
      throw new UnauthorizedException('Sign in with your wallet');
    const rows = await this.db.query(
      `SELECT address FROM profile_media_auth WHERE scope=$1 AND id=$2
      AND kind='session' AND expires_at>now()`,
      [this.config.scope, purposePrefix(purpose) + this.hash(header.slice(7))],
    );
    if (!rows.length)
      throw new UnauthorizedException('Sign in with your wallet');
    return rows[0].address;
  }
  // The browser holds the management key in an HttpOnly cookie. Media
  // consumers get a separate read-only bearer and cannot change preferences.
  viewerToken(key: string, origin: string) {
    return this.hash('viewer:' + origin + ':' + key);
  }

  async settings(
    key: string,
    origin: string,
    address: string,
    showNsfw?: boolean,
  ) {
    if (!/^[a-f0-9]{64}$/.test(key) || !imageAddress(address))
      throw new UnauthorizedException();
    const token = this.viewerToken(key, origin);
    const params = [this.config.scope, 'settings:' + this.hash(token), address];
    const result = await this.db.transaction(async (db) => {
      const [session] = await db.query(
        `SELECT expires_at FROM profile_media_auth
         WHERE scope=$1 AND id=$2 AND address=$3 AND kind='session' AND expires_at>now()
         FOR UPDATE`,
        params,
      );
      if (!session) throw new UnauthorizedException();
      const pref = [this.config.scope, address];
      if (showNsfw !== undefined) {
        await db.query(
          `INSERT INTO profile_media_preferences(scope,address,show_nsfw)
          VALUES($1,$2,$3) ON CONFLICT(scope,address) DO UPDATE SET show_nsfw=excluded.show_nsfw`,
          [...pref, showNsfw],
        );
      }
      const [saved] = await db.query(
        'SELECT show_nsfw FROM profile_media_preferences WHERE scope=$1 AND address=$2',
        pref,
      );
      let expiresAt = new Date(session.expires_at).getTime();
      const renewed = expiresAt - Date.now() < VIEWER_SESSION_MS / 2;
      if (renewed) {
        expiresAt = Date.now() + VIEWER_SESSION_MS;
        await db.query(
          'UPDATE profile_media_auth SET expires_at=$3 WHERE scope=$1 AND id=$2',
          [params[0], params[1], new Date(expiresAt)],
        );
      }
      return { showNsfw: saved?.show_nsfw === true, expiresAt, renewed };
    });
    const { renewed, ...state } = result;
    return { renewed, state: { token, address, ...state } };
  }

  // The streaming service and image routes share the same live decision.
  async viewerActive(digest: string) {
    if (!this.config.enabled || !/^[a-f0-9]{64}$/.test(digest)) return false;
    const rows = await this.db.query(
      `SELECT 1 FROM profile_media_auth a JOIN profile_media_preferences p USING(scope,address)
       WHERE a.scope=$1 AND a.id=$2 AND a.kind='session' AND a.expires_at>now() AND p.show_nsfw`,
      [this.config.scope, 'settings:' + digest],
    );
    return rows.length === 1;
  }

  async canView(header?: string) {
    return (
      typeof header === 'string' &&
      /^Bearer [a-f0-9]{64}$/.test(header) &&
      this.viewerActive(this.hash(header.slice(7)))
    );
  }

  async logout(header: string, viewing = false) {
    if (/^Bearer [a-f0-9]{64}$/.test(header || ''))
      await this.db.query(
        `DELETE FROM profile_media_auth WHERE scope=$1 AND id=$2 AND kind='session'`,
        [
          this.config.scope,
          (viewing ? 'settings:' : '') + this.hash(header.slice(7)),
        ],
      );
  }
  async acquireUpload(): Promise<string> {
    const lease = randomUUID();
    for (const slot of [0, 1]) {
      const rows = await this.db.query(
        `INSERT INTO profile_media_slots(scope,slot,lease,expires_at)
        VALUES($1,$2,$3,now()+interval '240 seconds') ON CONFLICT(scope,slot)
        DO UPDATE SET lease=$3,expires_at=excluded.expires_at WHERE profile_media_slots.expires_at<now() RETURNING lease`,
        [this.config.scope, slot, lease],
      );
      if (rows.length) return lease;
    }
    throw new HttpException(
      {
        message: 'Image processing is busy. Try again shortly.',
        retryAfter: 5,
      },
      429,
    );
  }
  async releaseUpload(lease: string) {
    await this.db.query(
      'DELETE FROM profile_media_slots WHERE scope=$1 AND lease=$2',
      [this.config.scope, lease],
    );
  }
}
