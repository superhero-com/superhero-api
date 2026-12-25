import { ServiceUnavailableException } from '@nestjs/common';

export const IMAGE_POLICY = 'still-image-v1';
export type ImageStatus = 'no_flags' | 'review' | 'blocked';

export function imageScreened(asset: {
  screen_policy?: string;
  screen_status?: string;
}) {
  return (
    asset.screen_policy === IMAGE_POLICY &&
    ['no_flags', 'review', 'blocked'].includes(asset.screen_status ?? '')
  );
}

export function screeningStatus(receipt?: {
  policy: string;
  status: ImageStatus;
}): ImageStatus {
  if (
    receipt?.policy !== IMAGE_POLICY ||
    !['no_flags', 'review', 'blocked'].includes(receipt.status)
  )
    throw new ServiceUnavailableException('Image screening unavailable');
  return receipt.status;
}

export function imageCleared(asset: {
  screen_policy?: string;
  screen_status?: string;
}) {
  return (
    asset.screen_policy === IMAGE_POLICY && asset.screen_status === 'no_flags'
  );
}
