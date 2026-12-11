import { Node } from '@aeternity/aepp-sdk';
import { NETWORK_MAINNET, NETWORK_TESTNET } from './network';

// The HTTP client loses errors on gzipped bodies, so a reply cut off midway would hang forever.
export function createNode(url: string): Node {
  const node = new Node(url);
  node.pipeline.addPolicy({
    name: 'plain-replies',
    sendRequest(request, next) {
      request.headers.set('Accept-Encoding', 'identity');
      return next(request);
    },
  });
  return node;
}

// No timeout here: payouts are broadcast through these nodes.
export const nodes: { instance: Node; name: string }[] = [
  {
    name: NETWORK_MAINNET.name,
    instance: createNode(NETWORK_MAINNET.url),
  },
  {
    name: NETWORK_TESTNET.name,
    instance: createNode(NETWORK_TESTNET.url),
  },
];
