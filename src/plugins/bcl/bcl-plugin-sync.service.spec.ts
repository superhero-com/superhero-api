import BigNumber from 'bignumber.js';
import { priceJson, TEST_RATES } from '@/test/harness/transaction-prices';
import { CurrencyRates } from '@/utils/types';
import { SyncDirectionEnum } from '../plugin.interface';
import { BclPluginSyncService } from './bcl-plugin-sync.service';
import { TransactionDataService } from './services/transaction-data.service';

describe('BclPluginSyncService live broadcast', () => {
  const tx = {
    hash: 'th_trade',
    function: 'buy',
    caller_id: 'ak_trader',
    block_height: 500,
    micro_time: '1766000000000',
    raw: {},
  } as any;

  it('sends a trade with its price in every currency, not as it is stored', async () => {
    const data = new TransactionDataService({
      getLatestRates: async () => TEST_RATES as CurrencyRates,
    } as any);
    const parsed = {
      amount: new BigNumber(3),
      volume: new BigNumber(20),
      total_supply: new BigNumber(120),
      protocol_reward: new BigNumber(7),
      _should_revalidate: false,
    };
    const txData = await data.prepareTransactionData(
      'ct_sale',
      tx,
      parsed,
      data.calculatePrices(tx, parsed),
    );
    const handleTokenHistory = jest.fn();
    const service = new BclPluginSyncService(
      {
        processTransaction: async () => ({
          txData,
          isSupported: true,
          transactionToken: { sale_address: 'ct_sale' },
        }),
      } as any,
      { handleTokenHistory } as any,
      {} as any,
    );

    await service.processTransaction(tx, SyncDirectionEnum.Live);

    const price = (ae: string) => JSON.parse(priceJson(ae));
    const [[sent]] = handleTokenHistory.mock.calls;
    expect(JSON.parse(JSON.stringify(sent))).toEqual({
      sale_address: 'ct_sale',
      token: { sale_address: 'ct_sale' },
      data: {
        sale_address: 'ct_sale',
        tx_type: 'buy',
        tx_hash: 'th_trade',
        block_height: 500,
        address: 'ak_trader',
        volume: '20',
        protocol_reward: '7',
        amount: price('3'),
        unit_price: price('0.15'),
        previous_buy_price: price('0.15'),
        buy_price: price('0.15'),
        total_supply: '120',
        market_cap: price('18'),
        created_at: new Date(1766000000000).toISOString(),
        verified: true,
      },
    });
  });
});
