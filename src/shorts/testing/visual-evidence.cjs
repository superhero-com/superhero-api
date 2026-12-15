function visualEvidence(record, status = 'no_flags') {
  const score = status === 'blocked' ? 0.9 : status === 'review' ? 0.4 : 0.01;
  const labels = [{ topic: 'Art', score: 0.9 }];
  const duration = record.duration;
  const times = Array.from({ length: Math.floor(duration * 2) + 1 }, (_, i) => i / 2);
  const frames = times.map(at => ({ at, sha256: 'c'.repeat(64), nsfwScore: score, labels }));
  return { status, sourceSha256: record.original.sha256, evidenceHash: 'a'.repeat(64),
    policy: 'visual-review-v1', reason: 'Scanner screening result', duration, sampling: '2 fps',
    labels, models: { safety: { repository: 'safety', revision: 'a'.repeat(40) }, topics: { repository: 'topics', revision: 'b'.repeat(40) } },
    frames, frameCount: frames.length, maxNsfwScore: score, humanReviewRequired: true, checkedAt: Date.now() };
}
module.exports = { visualEvidence };
