import BigNumber from 'bignumber.js';
import {
  chainStateChanges,
  holdersChanges,
} from './token-refresh-compare.util';

describe('chainStateChanges', () => {
  const stored = {
    total_supply: new BigNumber('1000'),
    price: new BigNumber('0.000000063'),
    sell_price: new BigNumber('0.00000006'),
    market_cap: new BigNumber('0.000063'),
    dao_balance: new BigNumber('5'),
    address: 'ct_aex9',
    name: 'WORD',
    symbol: 'WORD',
    owner_address: 'ak_dao',
    beneficiary_address: 'ak_dao',
    bonding_curve_address: 'ct_curve',
    price_data: { ae: '6.3e-8', usd: '1' },
  };

  it('finds nothing when the read matches, whatever the number format', () => {
    expect(
      chainStateChanges(stored, {
        ...stored,
        total_supply: new BigNumber('1e3'),
        price: new BigNumber('6.3e-8'),
      }),
    ).toEqual([]);
  });

  it('ignores fiat, which follows the rates', () => {
    expect(
      chainStateChanges(stored, {
        ...stored,
        price_data: { ae: '6.3e-8', usd: '2' },
        sell_price_data: {},
        market_cap_data: {},
      }),
    ).toEqual([]);
  });

  it('reports each changed chain field', () => {
    expect(
      chainStateChanges(stored, {
        total_supply: new BigNumber('2000'),
        dao_balance: new BigNumber('0'),
        owner_address: 'ak_newdao',
        name: 'WORD',
      }),
    ).toEqual([
      'total_supply: 1000 -> 2000',
      'dao_balance: 5 -> 0',
      'owner_address: ak_dao -> ak_newdao',
    ]);
  });

  it('skips fields the read did not return, since they are not written', () => {
    expect(
      chainStateChanges(stored, { address: undefined, name: undefined }),
    ).toEqual([]);
  });

  it('reports a field filled for the first time', () => {
    expect(
      chainStateChanges(
        { address: null, total_supply: null },
        { address: 'ct_aex9', total_supply: new BigNumber(0) },
      ),
    ).toEqual(['total_supply: null -> 0', 'address: null -> ct_aex9']);
  });
});

describe('holdersChanges', () => {
  it('reports the count and the balances separately', () => {
    expect(
      holdersChanges(
        { holders_count: 2, digest: 'a' },
        { holders_count: 2, digest: 'a' },
      ),
    ).toEqual([]);
    expect(
      holdersChanges(
        { holders_count: 2, digest: 'a' },
        { holders_count: 2, digest: 'b' },
      ),
    ).toEqual(['holder balances']);
    expect(
      holdersChanges(
        { holders_count: 0, digest: null },
        { holders_count: 1, digest: 'b' },
      ),
    ).toEqual(['holders_count: 0 -> 1', 'holder balances']);
  });
});
