import { Encoded, Encoding, isAddressValid } from '@aeternity/aepp-sdk';
import { ACTIVE_NETWORK_ID, NETWORK_ID_MAINNET } from '@/configs/network';

export function validPostId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length <= 128 &&
    /^[A-Za-z0-9]+_v[1-9][0-9]*$/.test(id)
  );
}

export interface TimelineDeployment {
  network: string;
  contract: Encoded.ContractAddress;
  height: number;
}

export const TIMELINE_DEPLOYMENT = Symbol('TIMELINE_DEPLOYMENT');

export function timelineDeployment(
  network = ACTIVE_NETWORK_ID,
  env: NodeJS.ProcessEnv = process.env,
): TimelineDeployment | null {
  const contract = env.TIMELINE_LIKES_CONTRACT?.trim();
  const start = env.TIMELINE_LIKES_HEIGHT?.trim();
  if (contract === 'off') return null;
  if (!contract && !start) {
    if (network !== NETWORK_ID_MAINNET) return null;
    return {
      network,
      contract: 'ct_SvvMLP9zU9bCcwjWAG1JnwnzePDbC33fba21hVAQfv5yzy8QF',
      height: 1399632,
    };
  }
  const height = Number(start);
  if (
    !contract ||
    !isAddressValid(contract, Encoding.ContractAddress) ||
    !Number.isSafeInteger(height) ||
    height <= 0
  ) {
    throw new Error('Invalid timeline likes contract or deployment height');
  }
  return { network, contract: contract as Encoded.ContractAddress, height };
}
