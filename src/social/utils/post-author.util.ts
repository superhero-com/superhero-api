import { isContractSupported } from '../config/post-contracts.config';

/** Posts text signed by its author; any account can submit the call. */
export const RELAYED_POST_FUNCTION = 'post_without_tip_sig';

const ACCOUNT_ADDRESS = /^ak_[1-9A-HJ-NP-Za-km-z]{38,60}$/;

export interface PostCall {
  contractId?: string;
  function?: string;
  callerId?: string;
  returnType?: string;
  arguments?: { value?: any }[];
}

/**
 * The account a post belongs to. On a relayed post the caller only paid for
 * the call, so the author is the third argument. That argument is trusted only
 * when a known post contract accepted the call, because the contract is what
 * checks the author's signature.
 *
 * Returns null when a relayed call proves no author. It must not be indexed.
 */
export function resolvePostAuthor(call: PostCall): string | null {
  if (call.function !== RELAYED_POST_FUNCTION) {
    return call.callerId || '';
  }
  const author = call.arguments?.[2]?.value;
  return call.returnType === 'ok' &&
    isContractSupported(call.contractId ?? '') &&
    typeof author === 'string' &&
    ACCOUNT_ADDRESS.test(author)
    ? author
    : null;
}
