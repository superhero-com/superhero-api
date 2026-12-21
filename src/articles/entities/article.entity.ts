import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { ArticleStatus } from '../articles.constants';

/**
 * A long-form post. The Markdown body lives here; the feed post that
 * announces it lives on chain and is linked through `post_id`.
 */
@Entity({ name: 'articles' })
@Check('chk_articles_status', `"status" IN ('draft', 'published', 'hidden')`)
@Index('idx_articles_status_published_at_id', ['status', 'published_at', 'id'])
@Index('idx_articles_author_address_created_at', [
  'author_address',
  'created_at',
])
export class Article {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id: string;

  @Column({ type: 'varchar', length: 64 })
  author_address: string;

  @Column({ type: 'varchar', length: 160 })
  title: string;

  @Column({ type: 'text' })
  body: string;

  @Column({ type: 'text' })
  excerpt: string;

  @Column({ type: 'text', nullable: true })
  cover_url: string | null;

  @Column({ type: 'varchar', length: 16, default: 'draft' })
  status: ArticleStatus;

  @Column({ type: 'varchar', length: 32, nullable: true })
  post_id: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  language: string | null;

  @Column({ type: 'integer', default: 1 })
  reading_minutes: number;

  @Column({ type: 'timestamptz', nullable: true })
  published_at: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at: Date;
}
