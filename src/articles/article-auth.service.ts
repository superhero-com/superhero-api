import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'node:crypto';
import { LessThan, MoreThan, Repository } from 'typeorm';
import { verifyAeAddressSignature } from '@/profile/services/profile-signature.util';
import {
  ARTICLE_CHALLENGE_ID_PATTERN,
  ARTICLE_CHALLENGE_TTL_MS,
  ARTICLE_SESSION_TTL_MS,
  ARTICLE_TOKEN_PATTERN,
  articleSignInMessage,
} from './articles.constants';
import { ARTICLES_CONFIG, ArticlesConfig } from './articles.config';
import { ArticleAuth } from './entities/article-auth.entity';

export interface ArticleChallenge {
  id: string;
  message: string;
  expiresAt: number;
}

export interface ArticleSession {
  token: string;
  address: string;
  expiresAt: number;
}

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

/**
 * Wallet sign-in for article writes, the same shape as Shorts Studio and
 * profile images: a single-use challenge, a signature over its exact text,
 * then a 30-minute bearer token stored only as its sha256.
 */
@Injectable()
export class ArticleAuthService {
  private readonly logger = new Logger(ArticleAuthService.name);

  constructor(
    @InjectRepository(ArticleAuth)
    private readonly auth: Repository<ArticleAuth>,
    @Inject(ARTICLES_CONFIG) private readonly config: ArticlesConfig,
  ) {}

  /**
   * The origin named in the message. A browser always sends `Origin` on
   * these cross-site POSTs and a page cannot forge it, so it is used when it
   * is on the allow-list; anything else is refused rather than silently
   * swapped, because the client checks the origin and would reject it anyway.
   */
  resolveOrigin(header?: string): string {
    if (!header) return this.config.webOrigins[0];
    const origin = this.config.webOrigins.find((item) => item === header);
    if (!origin)
      throw new ForbiddenException('Articles cannot be signed from this site');
    return origin;
  }

  async challenge(
    address: string,
    originHeader?: string,
  ): Promise<ArticleChallenge> {
    const origin = this.resolveOrigin(originHeader);
    // No per-address cap: the address is unproven, so a cap lets anyone lock its
    // owner out. The per-IP RateLimitGuard and pruneExpired bound the table.
    const id = randomBytes(24).toString('hex');
    const expiresAt = Date.now() + ARTICLE_CHALLENGE_TTL_MS;
    const message = articleSignInMessage(origin, address, id, expiresAt);
    await this.auth.insert({
      id,
      kind: 'challenge',
      address,
      message,
      expires_at: new Date(expiresAt),
    });
    return { id, message, expiresAt };
  }

  async verify(id: unknown, signature: unknown): Promise<ArticleSession> {
    if (
      typeof id !== 'string' ||
      !ARTICLE_CHALLENGE_ID_PATTERN.test(id) ||
      typeof signature !== 'string' ||
      signature.length > 256
    )
      throw new UnauthorizedException('Invalid or expired wallet signature');
    // Delete first: a challenge is spent by any attempt, so it cannot be replayed.
    const result = await this.auth
      .createQueryBuilder()
      .delete()
      .where('id = :id AND kind = :kind', { id, kind: 'challenge' })
      .returning(['address', 'message', 'expires_at'])
      .execute();
    const row = (result.raw as ArticleAuth[])[0];
    if (
      !row?.message ||
      new Date(row.expires_at).getTime() <= Date.now() ||
      !verifyAeAddressSignature(row.address, row.message, signature)
    )
      throw new UnauthorizedException('Invalid or expired wallet signature');
    const token = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + ARTICLE_SESSION_TTL_MS;
    await this.auth.insert({
      id: sha256(token),
      kind: 'session',
      address: row.address,
      message: null,
      expires_at: new Date(expiresAt),
    });
    return { token, address: row.address, expiresAt };
  }

  /** Address behind a bearer token, or null when there is none or it is stale. */
  async addressFor(header?: string): Promise<string | null> {
    const match =
      typeof header === 'string' && ARTICLE_TOKEN_PATTERN.exec(header);
    if (!match) return null;
    const row = await this.auth.findOne({
      where: {
        id: sha256(match[1]),
        kind: 'session',
        expires_at: MoreThan(new Date()),
      },
    });
    return row?.address ?? null;
  }

  async requireAddress(header?: string): Promise<string> {
    const address = await this.addressFor(header);
    if (!address) throw new UnauthorizedException('Sign in with your wallet');
    return address;
  }

  async logout(header?: string): Promise<void> {
    const match =
      typeof header === 'string' && ARTICLE_TOKEN_PATTERN.exec(header);
    if (match)
      await this.auth.delete({ id: sha256(match[1]), kind: 'session' });
  }

  @Cron(CronExpression.EVERY_HOUR)
  async pruneExpired(): Promise<void> {
    try {
      await this.auth.delete({ expires_at: LessThan(new Date()) });
    } catch (error) {
      this.logger.warn(`Could not prune article sign-ins: ${String(error)}`);
    }
  }
}
