import * as nip19 from 'nostr-tools/nip19';

/**
 * Decode TG_BOT_NSEC to its secret key. @scure/base errors quote the string they
 * reject, so a mistyped key must never reach the terminal or a log through one.
 */
export function decodeBotNsec(value) {
  let decoded;
  try {
    decoded = nip19.decode(value);
  } catch {
    decoded = undefined;
  }
  if (decoded?.type !== 'nsec') {
    throw new Error('TG_BOT_NSEC is not a valid nsec');
  }
  return decoded.data;
}
