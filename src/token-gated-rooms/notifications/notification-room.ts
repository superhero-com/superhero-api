import type { Repository } from 'typeorm';
import type { Token } from '@/tokens/entities/token.entity';
import { isConfirmedRoom } from '../enums/nostr-room-state.enum';

export async function findConfirmedNotificationRoom(
  tokens: Repository<Token>,
  saleAddress: string,
): Promise<Pick<Token, 'symbol'> | null> {
  const token = await tokens.findOne({
    where: { sale_address: saleAddress },
    select: { nostr_room_state: true, room_id: true, symbol: true },
  });
  return isConfirmedRoom(token) ? token : null;
}
