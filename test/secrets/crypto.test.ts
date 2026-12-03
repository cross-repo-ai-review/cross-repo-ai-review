import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  generateKey,
  isValidKey,
  keyRingFrom,
  open,
  parseKey,
  seal,
  type KeyRing,
  type Sealed,
} from '../../src/secrets/crypto.js';

const key = () => randomBytes(32).toString('base64');
const ringOf = (current = key(), ...previous: string[]): KeyRing => {
  const ring = keyRingFrom({ encryptionKey: current, previousKeys: previous });
  if (ring === undefined) throw new Error('no ring');
  return ring;
};
/** Flips one bit of a base64 field. */
const flip = (b64: string): string => {
  const bytes = Buffer.from(b64, 'base64');
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  return bytes.toString('base64');
};
const PEM = `-----BEGIN RSA PRIVATE KEY-----\n${'MIIEowIBAAKCAQEA'.repeat(40)}\n-----END RSA PRIVATE KEY-----\n`;

describe('keys', () => {
  it('accepts 32 bytes of base64, and a generated key is one', () => {
    expect(isValidKey(key())).toBe(true);
    expect(isValidKey(generateKey())).toBe(true);
    expect(parseKey(generateKey(), 'K').key).toHaveLength(32);
  });

  it.each([
    ['empty', ''],
    ['too short', randomBytes(16).toString('base64')],
    ['too long', randomBytes(48).toString('base64')],
    ['not base64', 'this is not base64!!'],
    ['with spaces', `${key()} `],
    ['hex instead', randomBytes(32).toString('hex')],
  ])('refuses %s, without repeating it', (_name, bad) => {
    expect(isValidKey(bad)).toBe(false);
    let message = '';
    try {
      parseKey(bad, 'SECRETS_ENCRYPTION_KEY');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('SECRETS_ENCRYPTION_KEY');
    if (bad !== '') expect(message).not.toContain(bad);
  });

  it('gives a key the same id every time, and different keys different ids', () => {
    const a = key();
    expect(parseKey(a, 'K').id).toBe(parseKey(a, 'K').id);
    expect(parseKey(a, 'K').id).not.toBe(parseKey(key(), 'K').id);
    expect(parseKey(a, 'K').id).toMatch(/^[0-9a-f]{12}$/);
  });

  it('builds no ring without a current key, and checks every previous key', () => {
    expect(keyRingFrom({ previousKeys: [key()] })).toBeUndefined();
    expect(() => keyRingFrom({ encryptionKey: key(), previousKeys: ['nope'] })).toThrow(
      /SECRETS_ENCRYPTION_KEY_PREVIOUS/,
    );
  });
});

describe('seal and open', () => {
  it.each([
    ['a short value', 'hunter2'],
    ['a PEM', PEM],
    ['unicode', 'pässwörd ✓ 秘密'],
    ['an empty value', ''],
  ])('round-trips %s', (_name, value) => {
    const ring = ringOf();
    expect(open(ring, 'github-app', seal(ring, 'github-app', value))).toBe(value);
  });

  it('never stores the value, and uses a new nonce every time', () => {
    const ring = ringOf();
    const a = seal(ring, 'github-app', PEM);
    const b = seal(ring, 'github-app', PEM);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    for (const field of [a.nonce, a.ciphertext, a.tag])
      expect(Buffer.from(field, 'base64').toString('utf8')).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(a)).not.toContain('MIIEowIBAAKCAQEA');
  });

  describe('refuses, with the same error and no detail, when', () => {
    const ring = ringOf();
    const sealed = seal(ring, 'github-app', 'the secret');
    const fails = (r: KeyRing, name: string, s: Sealed) => {
      let caught: unknown;
      try {
        open(r, name, s);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'SECRET_DECRYPT_FAILED' });
      expect((caught as Error).message).not.toContain('the secret');
    };

    it('the ciphertext was changed', () => {
      fails(ring, 'github-app', { ...sealed, ciphertext: flip(sealed.ciphertext) });
    });
    it('the tag was changed', () => {
      fails(ring, 'github-app', { ...sealed, tag: flip(sealed.tag) });
    });
    it('the nonce was changed', () => {
      fails(ring, 'github-app', { ...sealed, nonce: flip(sealed.nonce) });
    });
    it('the ciphertext was shortened', () => {
      fails(ring, 'github-app', { ...sealed, ciphertext: sealed.ciphertext.slice(0, 4) });
    });
    it('it was copied onto another secret', () => {
      fails(ring, 'model-key', sealed);
    });
    it('it was relabelled with the id of another key', () => {
      const other = key();
      const both = keyRingFrom({ encryptionKey: key(), previousKeys: [other] });
      if (both === undefined) throw new Error('no ring');
      const mine = seal(both, 'github-app', 'the secret');
      // Same ciphertext, but claiming to be sealed under the previous key.
      fails(both, 'github-app', { ...mine, keyId: both.previous[0]?.id ?? '' });
    });
    it('no configured key matches', () => {
      fails(ringOf(), 'github-app', sealed);
    });
  });

  it('opens what an older key sealed, while that key is still configured', () => {
    const oldKey = key();
    const sealed = seal(ringOf(oldKey), 'github-app', 'older');
    const rotated = ringOf(key(), oldKey);
    expect(open(rotated, 'github-app', sealed)).toBe('older');
    expect(() =>
      open(ringOf(rotated.current.key.toString('base64')), 'github-app', sealed),
    ).toThrow(/cannot be decrypted/);
  });
});
