import { Encoding, isAddressValid } from '@aeternity/aepp-sdk';

export function parseShortTip(payload: string) {
  const match =
    /^TIP_SHORT:(ae_uat|ae_mainnet):(ct_[a-zA-Z0-9]+):([a-zA-Z0-9-]{1,80})$/.exec(
      payload,
    );
  if (!match || !isAddressValid(match[2], Encoding.ContractAddress))
    return null;
  return { network: match[1], contract: match[2], id: match[3] };
}
