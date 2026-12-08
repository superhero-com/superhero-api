import { Node } from '@aeternity/aepp-sdk';
import { createNode } from '@/configs/nodes';

/** The SDK never times out and merges identical pending GETs, so one hung request
 * blocks every retry. Not for the shared node: payouts are broadcast through it. */
export function createSocialGraphNode(url: string, timeoutMs = 60_000): Node {
  // Needs createNode's plain replies: an abort never reaches a gzipped body.
  const node = createNode(url);
  node.pipeline.addPolicy({
    name: 'request-deadline',
    sendRequest(request, next) {
      // `request.timeout` stops at the response headers; a stalled body would still hang.
      request.abortSignal = AbortSignal.timeout(timeoutMs);
      return next(request);
    },
  });
  return node;
}
