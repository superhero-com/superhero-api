import {
  Column,
  CreateDateColumn,
  Entity,
  ManyToMany,
  OneToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Post } from './post.entity';
import { Token } from '@/tokens/entities/token.entity';

@Entity({
  name: 'topics',
})
export class Topic {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({
    unique: true,
    length: 100,
  })
  name: string;

  @Column({
    nullable: true,
    length: 500,
  })
  description: string;

  @Column({
    default: 0,
  })
  post_count: number;

  // The post_topics.topic_id FK as BaseSchema created it. TypeORM 1 would
  // otherwise default it to CASCADE and synchronize would rewrite it.
  @ManyToMany(() => Post, (post) => post.topics, {
    onDelete: 'NO ACTION',
    onUpdate: 'NO ACTION',
  })
  posts: Post[];

  @OneToOne(() => Token, {
    persistence: false,
  })
  token?: Token;

  @CreateDateColumn({
    type: 'timestamp',
    default: () => 'CURRENT_TIMESTAMP(6)',
  })
  public created_at: Date;

  @Column({
    default: 0,
  })
  version: number;

  @UpdateDateColumn({
    type: 'timestamp',
    default: () => 'CURRENT_TIMESTAMP(6)',
    onUpdate: 'CURRENT_TIMESTAMP(6)',
  })
  public updated_at: Date;
}
