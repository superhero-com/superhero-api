import { POST_CONTRACTS } from '../config/post-contracts.config';
import { resolvePostAuthor } from './post-author.util';

const AUTHOR = 'ak_2swhLkgBPeeADxVTAVCJnZLY5NZtCFiM93JxsEaMuC59euuFRQ';
const RELAYER = 'ak_11111111111111111111111111111111273Yts';

const relayed = (overrides = {}) => ({
  contractId: POST_CONTRACTS[0].contractAddress,
  function: 'post_without_tip_sig',
  callerId: RELAYER,
  returnType: 'ok',
  arguments: [
    { value: 'gm' },
    { value: [] },
    { value: AUTHOR },
    { value: 'signature' },
  ],
  ...overrides,
});

describe('resolvePostAuthor', () => {
  it('gives a direct post to its caller', () => {
    expect(
      resolvePostAuthor(
        relayed({ function: 'post_without_tip', callerId: AUTHOR }),
      ),
    ).toBe(AUTHOR);
  });

  it('gives a relayed post to its signer, not to the account that paid', () => {
    expect(resolvePostAuthor(relayed())).toBe(AUTHOR);
  });

  it.each(['revert', 'error', undefined])(
    'trusts no author when the call ended with %s',
    (returnType) => {
      expect(resolvePostAuthor(relayed({ returnType }))).toBeNull();
    },
  );

  it('trusts no author named by another contract', () => {
    expect(
      resolvePostAuthor(relayed({ contractId: 'ct_someoneElse' })),
    ).toBeNull();
    expect(resolvePostAuthor(relayed({ contractId: undefined }))).toBeNull();
  });

  it.each([undefined, '', 'ct_notAnAccount', { value: AUTHOR }, [AUTHOR]])(
    'rejects a malformed author argument: %p',
    (value) => {
      expect(
        resolvePostAuthor(
          relayed({ arguments: [{ value: 'gm' }, { value: [] }, { value }] }),
        ),
      ).toBeNull();
    },
  );
});
