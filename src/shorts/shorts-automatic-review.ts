import type { ShortRecord } from './shorts.types';
import { validateVisualEvidence } from './shorts-safety.service';

/** Approval is an API decision over validated evidence for the immutable original. */
export function canAutomaticallyApprove(short: ShortRecord) {
  if (
    short.moderation !== 'pending' ||
    short.publication === 'withdrawn' ||
    short.safety?.status !== 'no_flags' ||
    !short.original?.sha256 ||
    short.reviewHistory?.at(-1)?.approved === false
  )
    return false;
  try {
    validateVisualEvidence(short.safety, short.original.sha256);
    return true;
  } catch {
    return false;
  }
}

export function applyAutomaticApproval(short: ShortRecord) {
  if (!canAutomaticallyApprove(short)) return false;
  short.moderation = 'approved';
  short.reviewReason =
    'Approved automatically: the video passed automated review.';
  short.automaticApproval = {
    policy: 'visual-review-v1',
    evidenceHash: short.safety.evidenceHash!,
    sourceSha256: short.original.sha256,
    at: Date.now(),
  };
  return true;
}
