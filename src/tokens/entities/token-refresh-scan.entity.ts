import { Column, Entity, PrimaryColumn } from 'typeorm';

// Every middleware transaction page up to scanned_height was read. Not in
// sync_state, which the API exposes.
@Entity({ name: 'token_refresh_scan' })
export class TokenRefreshScan {
  @PrimaryColumn()
  id: string;

  @Column({ type: 'integer' })
  scanned_height: number;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updated_at: Date;
}
