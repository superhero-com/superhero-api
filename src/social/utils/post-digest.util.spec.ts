import { decode, encode, Encoding, MemoryAccount } from '@aeternity/aepp-sdk';
import {
  parseSignature,
  postDigest,
  verifyPostSignature,
} from './post-digest.util';

// Relayed posts the deployed contract accepted, copied from the chain. They
// prove that this check and the contract agree.
const ACCEPTED = [
  {
    hash: 'th_ch2MsLiQz6SiSsH9WHTUeiyToxP6Y7xFKu1NLT4dVovSHzhD7',
    title: 'CF!',
    media: [],
    author: 'ak_2hX6YSNrjuBU6L2v2juntD6tyf9kvjhXHndanT4gi6mtAz6nr',
    signature:
      'ba_IWK9W02QViw7LmVMx2NhQFayYeDaKygUxDs9PNq4rAZf3B2oja4htMZAuC2rrOOAd9/5r1iU/SEVOzgaXlXxDXLs3Cw=',
  },
  {
    hash: 'th_aQqMM4Xd1Lmscxm1AzATN1iBiWc7CLcxGjtYZgYa9JLRKL9zT',
    title: 'Test00001',
    media: [
      'https://media2.giphy.com/media/6E5UgTuvUR0b3OLgWV/giphy.gif?cid=685697e5xus10qw1nuz9hwoy5ehav7q63ppmu78wrj3c9203&ep=v1_gifs_trending&rid=giphy.gif&ct=g',
    ],
    author: 'ak_27QkBcvXxr7PkJXKBtLg5ndQHCTQ5g9gfFbQqnSUkkfVcV2dxE',
    signature:
      'ba_h/pm5950U0+UvlJ2VQAX+y254Q7MSw3ELa/pg+/j0kmma/TXWOE9PXY0AkU3K8XXH6WgtQQMiQ2GPRLd9SZVC5hGHwA=',
  },
] as const;

const bytes = (value: string) =>
  Uint8Array.from(decode(value as `ba_${string}`));

describe('post signatures', () => {
  it.each(ACCEPTED)(
    'accepts what the contract accepted in $hash',
    ({ title, media, author, signature }) => {
      const sig = bytes(signature);
      expect(verifyPostSignature(author, title, [...media], sig)).toBe(true);
      expect(verifyPostSignature(author, `${title} `, [...media], sig)).toBe(
        false,
      );
      expect(verifyPostSignature(author, title, [...media, 'x'], sig)).toBe(
        false,
      );
    },
  );

  it('refuses the signature of another account', () => {
    const [first, second] = ACCEPTED;
    expect(
      verifyPostSignature(
        second.author,
        first.title,
        [],
        bytes(first.signature),
      ),
    ).toBe(false);
  });

  // Not a wish: the contract joins text and media without a separator. The
  // indexer rule relies on both splits having one digest.
  it('fits another split of the same characters, as on the chain', () => {
    const { title, media, author, signature } = ACCEPTED[1];
    const joined = title + media[0];
    expect(postDigest(joined, [])).toEqual(postDigest(title, [...media]));
    expect(verifyPostSignature(author, joined, [], bytes(signature))).toBe(
      true,
    );
  });

  it('accepts what the built-in wallet signs', async () => {
    const account = MemoryAccount.generate();
    const signature = await account.signMessage(
      postDigest('مرحبا 👋', ['ipfs://a', 'ipfs://b']) as unknown as string,
    );
    expect(
      verifyPostSignature(
        account.address,
        'مرحبا 👋',
        ['ipfs://a', 'ipfs://b'],
        signature,
      ),
    ).toBe(true);
  });

  it('reads sg_ and hex, and nothing else', () => {
    const value = new Uint8Array(64).fill(7);
    const hex = Buffer.from(value).toString('hex');
    expect(parseSignature(hex)).toEqual(value);
    expect(parseSignature(encode(value, Encoding.Signature))).toEqual(value);
    for (const wrong of [
      '',
      'sg_nope',
      hex.slice(2),
      `${hex}00`,
      'x'.repeat(128),
    ])
      expect(parseSignature(wrong)).toBeUndefined();
  });
});
