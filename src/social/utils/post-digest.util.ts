import { decode, hash, verifyMessageSignature } from '@aeternity/aepp-sdk';

/**
 * What an author signs for `post_without_tip_sig`: a hash of the text followed
 * by every media entry. The contract joins them without a separator, so the
 * same signature also fits another split of the same characters.
 */
export function postDigest(title: string, media: string[]): Buffer {
  return hash(title + media.join(''));
}

/** Checks a post signature the way the contract does. */
export function verifyPostSignature(
  author: string,
  title: string,
  media: string[],
  signature: Uint8Array,
): boolean {
  try {
    return (
      signature.length === 64 &&
      verifyMessageSignature(
        // Declared as text, but the SDK hashes the bytes it is given.
        postDigest(title, media) as unknown as string,
        signature,
        author as `ak_${string}`,
      )
    );
  } catch {
    return false;
  }
}

/** Reads a signature as `sg_...` or hex; undefined when it is neither. */
export function parseSignature(value: string): Uint8Array | undefined {
  try {
    const bytes = value.startsWith('sg_')
      ? Uint8Array.from(decode(value as `sg_${string}`))
      : /^[a-f0-9]{128}$/i.test(value)
        ? Uint8Array.from(Buffer.from(value, 'hex'))
        : undefined;
    return bytes?.length === 64 ? bytes : undefined;
  } catch {
    return undefined;
  }
}
