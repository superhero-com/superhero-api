import {
  Column,
  Entity,
  Generated,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { Token } from './token.entity';

// A token whose row may differ from chain (touched, rewritten by the create
// replay, or zeroed by a failed read). It goes only after a clean re-read.
@Entity({ name: 'token_refresh_mark' })
export class TokenRefreshMark {
  @PrimaryColumn()
  sale_address: string;

  // Renewed on every mark, so a refresh that started earlier cannot clear a
  // later mark.
  @Column({ type: 'bigint' })
  @Generated('increment')
  version: string;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  marked_at: Date;

  @ManyToOne(() => Token, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'sale_address', referencedColumnName: 'sale_address' })
  token?: Token;
}
