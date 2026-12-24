import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  JoinTable,
  ManyToMany,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { isMarkedEdit } from '@/articles/article-reference';
import { Topic } from './topic.entity';

@Entity({
  name: 'posts',
})
@Index('IDX_POSTS_CREATED_AT', ['created_at'])
@Index('IDX_POSTS_SENDER_ADDRESS_CREATED_AT', ['sender_address', 'created_at'])
// Serves comment lookups and each level of the popular-ranking thread CTE;
// Postgres does not index FK columns automatically.
@Index('IDX_POSTS_POST_ID', ['post_id'])
// Serves the content-language filter on the posts and popular feeds.
@Index('IDX_POSTS_LANGUAGE_CREATED_AT', ['language', 'created_at'])
// Lets `GET /api/posts/:id` (`id = :id OR slug = :id`) avoid a full scan.
@Index('IDX_POSTS_SLUG', ['slug'])
// Searches and topic feeds look up the few article edits among all posts.
@Index('IDX_POSTS_ARTICLE_EDITS', ['sender_address'], {
  where: isMarkedEdit('media'),
})
export class Post {
  @PrimaryColumn()
  id: string;

  @Column({ nullable: true })
  post_id: string;

  @Column({ nullable: true })
  slug: string;

  @ManyToOne(() => Post, (post) => post.id, {
    nullable: true,
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'post_id' })
  parent_post: Post;

  @Column({
    unique: true,
  })
  tx_hash: string;

  @Column('json')
  tx_args: any[];

  @Index()
  @Column()
  sender_address: string;

  @Column()
  contract_address: string;

  @Column()
  type: string;

  @Column()
  content: string;

  @Column('jsonb', {
    default: () => "'[]'",
  })
  token_mentions: string[];

  // No cascade: it would save the topics too, with the counts they had when read.
  @ManyToMany(() => Topic, (topic) => topic.posts)
  @JoinTable({
    name: 'post_topics',
    joinColumn: {
      name: 'post_id',
      referencedColumnName: 'id',
    },
    inverseJoinColumn: {
      name: 'topic_id',
      referencedColumnName: 'id',
    },
  })
  topics: Topic[];

  // Detected script/language. `null` means not yet processed; `und` means
  // processed with no supported script found. Values match the web locale codes.
  @Column({ type: 'varchar', length: 8, nullable: true })
  language: string | null;

  @Column('json', { default: [] })
  media: string[];

  @Column()
  total_comments: number;

  @Column({
    default: false,
  })
  is_hidden: boolean;

  @Column({
    default: 0,
  })
  version: number;

  @CreateDateColumn({
    type: 'timestamp',
    default: () => 'CURRENT_TIMESTAMP(6)',
  })
  public created_at: Date;
}
