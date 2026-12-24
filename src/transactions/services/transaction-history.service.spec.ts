import { BadRequestException } from '@nestjs/common';
import moment from 'moment';
import { Token } from '@/tokens/entities/token.entity';
import { TransactionHistoryService } from './transaction-history.service';

// What the service refuses before it touches the database. Candles and
// previews are covered by the integration specs of this service and of
// HistoricalController.
describe('TransactionHistoryService input checks', () => {
  const query = jest.fn();
  const createQueryBuilder = jest.fn();
  const service = new TransactionHistoryService(
    { createQueryBuilder } as any,
    {} as any,
    { query } as any,
  );
  const token = Object.assign(new Token(), { sale_address: 'ct_sale' });
  const start = moment.utc('2026-01-01T00:00:00Z');

  const paginated = (overrides: object) =>
    service.getPaginatedHistoricalData({
      token,
      interval: 3600,
      page: 1,
      limit: 100,
      ...overrides,
    } as any);
  const ranged = (overrides: object) =>
    service.getHistoricalData({
      token,
      interval: 3600,
      startDate: start,
      endDate: start.clone().add(1, 'hour'),
      mode: 'normal',
      ...overrides,
    } as any);

  afterEach(() => {
    expect(query).not.toHaveBeenCalled();
    expect(createQueryBuilder).not.toHaveBeenCalled();
  });

  describe.each([
    ['getPaginatedHistoricalData', paginated],
    ['getHistoricalData', ranged],
  ])('%s', (_, fetchHistory) => {
    it.each([
      "ae' || (SELECT 1) || '",
      'zzz',
      '__proto__',
      'constructor',
      ['ae', 'usd'],
    ])('rejects convertTo %p', async (convertTo) => {
      await expect(fetchHistory({ convertTo })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it.each([0, -60, 1.5, Number.NaN])(
      'rejects interval %p',
      async (interval) => {
        await expect(fetchHistory({ interval })).rejects.toBeInstanceOf(
          BadRequestException,
        );
      },
    );
  });

  it.each([
    ['an invalid start date', { startDate: moment.invalid() }],
    ['an invalid end date', { endDate: moment.invalid() }],
    [
      'one interval more than the cap',
      { interval: 60, endDate: start.clone().add(3_001, 'minutes') },
    ],
  ])('getHistoricalData rejects %s', async (_, overrides) => {
    await expect(ranged(overrides)).rejects.toBeInstanceOf(BadRequestException);
  });
});
