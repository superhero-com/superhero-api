const redisMock = {
  set: jest.fn(),
  on: jest.fn(),
};

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => redisMock),
}));

import { TokenHoldersLockService } from './token-holders-lock.service';

describe('TokenHoldersLockService.claimRefresh', () => {
  let service: TokenHoldersLockService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new TokenHoldersLockService();
  });

  it('claims with an atomic set-if-absent that expires after the interval', async () => {
    redisMock.set.mockResolvedValueOnce('OK');

    await expect(service.claimRefresh('ct_sale', 600_000)).resolves.toBe(true);
    expect(redisMock.set).toHaveBeenCalledWith(
      'throttle:syncTokenHolders:ct_sale',
      '1',
      'PX',
      600_000,
      'NX',
    );
  });

  it('refuses while an earlier claim is still live', async () => {
    redisMock.set.mockResolvedValueOnce(null);

    await expect(service.claimRefresh('ct_sale', 600_000)).resolves.toBe(false);
  });

  it('keeps refresh claims apart from sync locks', async () => {
    redisMock.set.mockResolvedValue('OK');

    await service.claimRefresh('ct_sale', 600_000);
    await service.acquireLock('ct_sale');

    const [claimKey] = redisMock.set.mock.calls[0];
    const [lockKey] = redisMock.set.mock.calls[1];
    expect(claimKey).not.toBe(lockKey);
  });
});
