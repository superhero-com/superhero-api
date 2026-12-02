import {
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';

export const SHORTS_OPTIONAL_STARTUP = Symbol('SHORTS_OPTIONAL_STARTUP');

/** A failed optional startup stays disabled until the API is restarted. */
@Injectable()
export class ShortsAvailabilityService {
  private disabled = false;

  constructor(
    @Optional()
    @Inject(SHORTS_OPTIONAL_STARTUP)
    readonly optionalStartup = false,
  ) {}

  get available() {
    return !this.disabled;
  }

  disable() {
    this.disabled = true;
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
  } catch {
    const firstFailure = availability.available;
    availability.disable();
    if (firstFailure)
      new Logger(component).warn(
        'Shorts disabled: initialization failed. Check this component configuration and dependencies, then restart. The API will continue; Shorts operations return 503',
      );
  }
}
