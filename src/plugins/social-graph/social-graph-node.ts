import { Node } from '@aeternity/aepp-sdk';

/** The SDK never times out and merges identical pending GETs, so one hung request
 * blocks every retry. Not for the shared node: payouts are broadcast through it. */
export function createSocialGraphNode(url: string, timeoutMs = 60_000): Node {
  const node = new Node(url);
  node.pipeline.addPolicy({
    name: 'request-deadline',
    sendRequest(request, next) {
      // The HTTP client loses errors on gzipped bodies, so an abort would never reach the reader.
      request.headers.set('Accept-Encoding', 'identity');
      // `request.timeout` stops at the response headers; a stalled body would still hang.
      request.abortSignal = AbortSignal.timeout(timeoutMs);
      return next(request);
    },
  });
  return node;
}
