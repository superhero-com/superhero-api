import { fetchJson } from '@/utils/common';
import { Token } from '@/tokens/entities/token.entity';
import { StaleTokenSyncService } from './stale-token-sync.service';

jest.mock('@/utils/common', () => ({
  ...jest.requireActual('@/utils/common'),
  fetchJson: jest.fn(),
}));

describe('StaleTokenSyncService', () => {
  const update = jest.fn();
  const syncHolders = jest.fn();
  const service = new StaleTokenSyncService(
    { update } as any,
    { loadAndSaveTokenHoldersFromMdw: syncHolders } as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const token = {
    sale_address: 'ct_sale',
    last_tx_hash: 'th_current',
    last_sync_block_height: 1000,
    holder_trade_version: '2',
  } as Token;

  beforeEach(() => jest.clearAllMocks());

  it.each([
    ['matches the live cursor', 'th_current', 1000],
    ['lags the live cursor', 'th_old', 999],
  ])('skips a token when middleware %s', async (_case, hash, block_height) => {
    jest
      .mocked(fetchJson)
      .mockResolvedValue({ data: [{ hash, block_height }] });

    await expect(service.reconcileToken(token)).resolves.toBe(false);
    expect(update).not.toHaveBeenCalled();
    expect(syncHolders).not.toHaveBeenCalled();
  });
});
