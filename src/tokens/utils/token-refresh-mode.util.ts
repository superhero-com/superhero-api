// TOKEN_DAILY_REFRESH_MODE; .env.example describes each mode. shadow is
// temporary: once changed is on, remove it with its compare util, the shadow
// hit table and the shadowCompare job fields.
export type TokenRefreshMode = 'full' | 'shadow' | 'changed';

const MODES: readonly TokenRefreshMode[] = ['full', 'shadow', 'changed'];

export function getTokenRefreshMode(
  raw: string | undefined = process.env.TOKEN_DAILY_REFRESH_MODE,
): TokenRefreshMode {
  const value = raw?.trim().toLowerCase();
  return MODES.includes(value as TokenRefreshMode)
    ? (value as TokenRefreshMode)
    : 'full';
}
