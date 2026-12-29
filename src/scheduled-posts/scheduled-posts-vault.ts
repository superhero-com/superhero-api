import { gcm } from '@noble/ciphers/aes.js';
import { managedNonce } from '@noble/ciphers/utils.js';
import type { EncryptionKey } from './scheduled-posts.config';

export type SealedKind = 'signature' | 'transaction';
export interface Sealed {
  data: Buffer;
  keyId: string;
}

// AES-256-GCM. The library puts a new random nonce in front of every value.
const cipher = managedNonce(gcm);

/** A value only opens for the record, author and purpose it was sealed for. */
const context = (kind: SealedKind, id: string, author: string) =>
  Uint8Array.from(
    Buffer.from(`superhero-scheduled-post:v1:${kind}:${id}:${author}`, 'utf8'),
  );

/** Keeps signatures unreadable in the database until they are published. */
export class ScheduledPostsVault {
  constructor(private readonly keys: EncryptionKey[]) {}

  seal(
    kind: SealedKind,
    id: string,
    author: string,
    value: Uint8Array,
  ): Sealed {
    const [{ id: keyId, key }] = this.keys;
    const data = cipher(key, context(kind, id, author)).encrypt(
      Uint8Array.from(value),
    );
    return { data: Buffer.from(data), keyId };
  }

  open(
    kind: SealedKind,
    id: string,
    author: string,
    { data, keyId }: Sealed,
  ): Uint8Array {
    const found = this.keys.find((entry) => entry.id === keyId);
    if (!found) throw new Error('Encryption key is not configured');
    return cipher(found.key, context(kind, id, author)).decrypt(
      Uint8Array.from(data),
    );
  }
}
