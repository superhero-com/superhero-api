import { getTokenRefreshMode } from './token-refresh-mode.util';

describe('getTokenRefreshMode', () => {
  const original = process.env.TOKEN_DAILY_REFRESH_MODE;

  // An undefined argument falls back to the variable.
  beforeEach(() => {
    delete process.env.TOKEN_DAILY_REFRESH_MODE;
  });

  afterEach(() => {
    if (original === undefined) {
      delete process.env.TOKEN_DAILY_REFRESH_MODE;
    } else {
      process.env.TOKEN_DAILY_REFRESH_MODE = original;
    }
  });

  it.each([
    [undefined, 'full'],
    ['', 'full'],
    ['full', 'full'],
    ['shadow', 'shadow'],
    [' Changed ', 'changed'],
    ['true', 'full'],
    ['incremental', 'full'],
  ])('reads %p as %p', (raw, mode) => {
    expect(getTokenRefreshMode(raw)).toBe(mode);
  });
});
