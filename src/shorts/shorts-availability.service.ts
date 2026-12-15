import {
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';

export const SHORTS_OPTIONAL_STARTUP = Symbol('SHORTS_OPTIONAL_STARTUP');

const startupReasons = new Map<string, string>([
  ['42501', 'database-permission-denied'],
  ['28P01', 'database-authentication-failed'],
  ['42P01', 'database-migration-missing'],
  ['42883', 'database-migration-missing'],
  ['SH401', 'database-authority-unavailable'],
  ['53300', 'database-connections-exhausted'],
  ['57014', 'database-operation-timed-out'],
  ['ECONNREFUSED', 'dependency-unreachable'],
  ['ENOTFOUND', 'dependency-unreachable'],
  ['EAI_AGAIN', 'dependency-unreachable'],
  ['ETIMEDOUT', 'dependency-timed-out'],
  ['EACCES', 'filesystem-permission-denied'],
  ['ENOSPC', 'filesystem-full'],
  ['Media storage deployment does not match the API', 'media-release-mismatch'],
  [
    'Media storage credentials belong on the media host',
    'media-credentials-in-api',
  ],
  ['On-chain bytecode mismatch', 'contract-bytecode-mismatch'],
  [
    'Node network does not match the Shorts release',
    'contract-network-mismatch',
  ],
]);

function startupReason(error: unknown): string {
  if (!error || typeof error !== 'object') return 'initialization-failed';
  // Never return upstream messages, SQL, URLs, credentials or arbitrary codes.
  for (const field of ['code', 'message'] as const) {
    const value = (error as { code?: unknown; message?: unknown })[field];
    if (typeof value === 'string' && startupReasons.has(value))
      return startupReasons.get(value)!;
  }
  return 'initialization-failed';
}

/** A failed optional startup stays disabled until the API is restarted. */
@Injectable()
export class ShortsAvailabilityService {
  private disabled = false;
  private failure?: { component: string; reason: string };

  constructor(
    @Optional()
    @Inject(SHORTS_OPTIONAL_STARTUP)
    readonly optionalStartup = false,
  ) {}

  get available() {
    return !this.disabled;
  }

  disable(component = 'unknown', error?: unknown) {
    if (!this.disabled)
      this.failure = {
        component: /^[a-zA-Z][a-zA-Z0-9]{0,79}$/.test(component)
          ? component
          : 'unknown',
        reason: startupReason(error),
      };
    this.disabled = true;
  }

  startupStatus() {
    return {
      version: 1,
      initialized: !this.disabled,
      ...(this.failure ? { failure: { ...this.failure } } : {}),
    };
  }

  assertAvailable() {
    if (this.disabled)
      throw new ServiceUnavailableException('Shorts is unavailable');
  }
}

/** Only the optional API feature may absorb a failed initialization. Standalone
 * publishers, signers and maintenance processes retain their startup failures. */
export async function shortsStartup(
  availability: ShortsAvailabilityService | undefined,
  component: string,
  initialize: () => Promise<unknown>,
): Promise<void> {
  if (!availability?.optionalStartup) {
    await initialize();
    return;
  }
  if (!availability.available) return;
  try {
    await initialize();
  } catch (error) {
    const firstFailure = availability.available;
    availability.disable(component, error);
    if (firstFailure)
      new Logger(component).warn(
        `Shorts disabled: ${availability.startupStatus().failure!.reason}. Check this component configuration and dependencies, then restart. The API will continue; Shorts operations return 503`,
      );
  }
}
