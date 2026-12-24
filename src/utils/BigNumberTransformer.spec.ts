import BigNumber from 'bignumber.js';
import { BigNumberTransformer } from './BigNumberTransformer';

describe('BigNumberTransformer', () => {
  it.each([null, undefined])('passes %p through both ways', (empty) => {
    expect(BigNumberTransformer.from(empty)).toBe(empty);
    expect(BigNumberTransformer.to(empty)).toBe(empty);
  });

  // One aetto, and more than a double holds: String() would write an exponent
  // for these, and Number() would round them.
  it.each([
    '0',
    '-1.5',
    '123.45',
    '0.000000000000000001',
    '1000000000000000000000000000000',
    '25128904.695906123456789012',
  ])('keeps every digit of %s, in plain notation', (stored) => {
    const loaded = BigNumberTransformer.from(stored);

    expect(loaded).toBeInstanceOf(BigNumber);
    expect(BigNumberTransformer.to(loaded)).toBe(stored);
  });

  it('loads a column the driver returned as a number', () => {
    expect(BigNumberTransformer.from(123.45)).toEqual(new BigNumber('123.45'));
  });
});
