import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { Token } from './token.entity';

// A shadow-mode alarm, kept until the next complete scan shows whether
// changed mode would have re-read the token. Goes with shadow mode.
@Entity({ name: 'token_refresh_shadow_hit' })
export class TokenRefreshShadowHit {
  @PrimaryColumn()
  sale_address: string;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  hit_at: Date;

  @ManyToOne(() => Token, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'sale_address', referencedColumnName: 'sale_address' })
  token?: Token;
}
