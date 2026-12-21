import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * Wallet sign-in for article writes. A row is either a single-use
 * `challenge` (id = nonce, with the exact message to sign) or a `session`
 * (id = sha256 of the bearer token; the token itself is never stored).
 */
@Entity({ name: 'article_auth' })
@Index('idx_article_auth_expires_at', ['expires_at'])
export class ArticleAuth {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id: string;

  @Column({ type: 'varchar', length: 16 })
  kind: 'challenge' | 'session';

  @Column({ type: 'varchar', length: 64 })
  address: string;

  @Column({ type: 'text', nullable: true })
  message: string | null;

  @Column({ type: 'timestamptz' })
  expires_at: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  created_at: Date;
}
