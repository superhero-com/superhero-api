import { shortsJsonValue } from './shorts-environment';

/** API-only restricted login to its own PostgreSQL; never a media-host credential. */
export function shortsApiCoordinatorCredentials(env = process.env): {
  username: string;
  password: string;
} {
  const credentials = shortsJsonValue(
    env.SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON,
    'SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON',
    4096,
  );
  if (
    Object.keys(credentials).sort().join(',') !== 'password,username' ||
    typeof credentials.username !== 'string' ||
    !/^[a-z_][a-z0-9_]{0,62}$/.test(credentials.username) ||
    typeof credentials.password !== 'string' ||
    !credentials.password.trim() ||
    credentials.password.length > 1024
  )
    throw new Error('Invalid SHORTS_API_COORDINATOR_DB_CREDENTIALS_JSON');
  return credentials;
}
