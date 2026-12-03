import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { SecretDecryptError, SecretsKeyInvalidError } from './errors.js';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** An encryption key and the id stored beside what it encrypted. */
export interface SecretKey {
  /** Names the key, not the secret: a truncated hash of a random 256-bit key tells nothing about it. */
  id: string;
  key: Buffer;
}

/** The key new secrets are encrypted with, and older keys that can still decrypt (rotation). */
export interface KeyRing {
  current: SecretKey;
  previous: readonly SecretKey[];
}

/** An encrypted secret as stored: everything needed to decrypt it except the key. */
export interface Sealed {
  keyId: string;
  nonce: string;
  ciphertext: string;
  tag: string;
}

/** Whether a string is a usable key: 32 bytes of base64. */
export function isValidKey(base64: string): boolean {
  return BASE64.test(base64) && Buffer.from(base64, 'base64').length === KEY_BYTES;
}

/** Reads a base64 key. Errors say which setting is wrong and never what it contained. */
export function parseKey(base64: string, which: string): SecretKey {
  const key = BASE64.test(base64) ? Buffer.from(base64, 'base64') : undefined;
  if (key?.length !== KEY_BYTES) throw new SecretsKeyInvalidError(which);
  return { id: createHash('sha256').update(key).digest('hex').slice(0, 12), key };
}

/** The key ring for a configuration, or undefined when no current key is set. */
export function keyRingFrom(config: {
  encryptionKey?: string;
  previousKeys: readonly string[];
}): KeyRing | undefined {
  if (config.encryptionKey === undefined) return undefined;
  const current = parseKey(config.encryptionKey, 'SECRETS_ENCRYPTION_KEY');
  const previous = config.previousKeys.map((k) => parseKey(k, 'SECRETS_ENCRYPTION_KEY_PREVIOUS'));
  return { current, previous };
}

/** A new random key, in the form the setting takes. */
export function generateKey(): string {
  return randomBytes(KEY_BYTES).toString('base64');
}

/**
 * The secret's name is authenticated with it, so a ciphertext copied onto another secret fails
 * to decrypt instead of yielding the wrong secret. (The key id needs no such binding: it picks
 * the key, so a ciphertext relabelled with another id is opened with the wrong key and fails.)
 */
const aad = (name: string) => Buffer.from(`crr-secret/v1/${name}`);

export function seal(ring: KeyRing, name: string, plaintext: string): Sealed {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, ring.current.key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(name));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    keyId: ring.current.id,
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

export function open(ring: KeyRing, name: string, sealed: Sealed): string {
  const key = [ring.current, ...ring.previous].find((k) => k.id === sealed.keyId);
  if (key === undefined) throw new SecretDecryptError(name);
  try {
    const decipher = createDecipheriv(ALGORITHM, key.key, Buffer.from(sealed.nonce, 'base64'), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad(name));
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch (error) {
    // Which part failed (key, nonce, tag, data) is not worth telling anyone.
    throw new SecretDecryptError(name, { cause: error });
  }
}
