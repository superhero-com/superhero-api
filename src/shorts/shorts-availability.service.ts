import { Injectable, ServiceUnavailableException } from '@nestjs/common';

/** A failed optional startup stays disabled until the API is restarted. */
@Injectable()
export class ShortsAvailabilityService {
  private disabled = false;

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
