import { describe, expect, it } from 'vitest';
import {
  createPasswordHasher,
  generateTemporaryPassword,
  passwordProblem,
  TEMPORARY_PASSWORD_LENGTH,
} from '../../src/users/password.js';

// A low cost keeps the tests quick; the default cost is the one in production.
const hasher = createPasswordHasher({ N: 2 ** 10, r: 8, p: 1 });

describe('password hashing', () => {
  it('verifies the password it hashed, and no other', async () => {
    const stored = await hasher.hash('correct horse battery');
    expect(await hasher.verify('correct horse battery', stored)).toBe(true);
    expect(await hasher.verify('correct horse batterz', stored)).toBe(false);
    expect(await hasher.verify('', stored)).toBe(false);
  });

  it('never stores the password, and salts every hash differently', async () => {
    const a = await hasher.hash('same password 123');
    const b = await hasher.hash('same password 123');
    expect(a).not.toBe(b);
    expect(a).not.toContain('same password');
    expect(a.startsWith('scrypt$1024$8$1$')).toBe(true);
  });

  it('treats the same text in different Unicode forms as one password', async () => {
    const stored = await hasher.hash('café au lait 1234');
    expect(await hasher.verify('café au lait 1234', stored)).toBe(true);
  });

  it('says no, never throws, for a stored value that is not one of ours', async () => {
    for (const stored of [
      '',
      'plain',
      'scrypt$1024$8$1$salt',
      'bcrypt$1024$8$1$c2FsdA==$a2V5',
      'scrypt$1000$8$1$c2FsdA==$a2V5', // not a power of two
      'scrypt$abc$8$1$c2FsdA==$a2V5',
      'scrypt$0$8$1$c2FsdA==$a2V5',
    ])
      expect(await hasher.verify('anything', stored), stored).toBe(false);
  });

  it('refuses a stored cost large enough to exhaust memory instead of running it', async () => {
    const started = Date.now();
    expect(await hasher.verify('x', `scrypt$${String(2 ** 30)}$8$1$c2FsdA==$a2V5`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('knows when a hash was made with a lower cost than the current one', async () => {
    const weak = await createPasswordHasher({ N: 2 ** 8, r: 8, p: 1 }).hash('some password 123');
    expect(hasher.needsRehash(weak)).toBe(true);
    expect(await hasher.verify('some password 123', weak)).toBe(true);
    expect(hasher.needsRehash(await hasher.hash('some password 123'))).toBe(false);
    expect(hasher.needsRehash('garbage')).toBe(true);
  });
});

describe('which passwords may be chosen', () => {
  const ctx = { username: 'alice@acme.com' };

  it('accepts twelve characters and up to 128, with no composition rules', () => {
    expect(passwordProblem('aaaaaaaaaaaa', ctx)).toBeUndefined();
    expect(passwordProblem('a'.repeat(128), ctx)).toBeUndefined();
  });

  it('counts characters, not bytes', () => {
    expect(passwordProblem('\u{1F600}'.repeat(12), ctx)).toBeUndefined();
    expect(passwordProblem('\u{1F600}'.repeat(11), ctx)).toMatch(/at least 12/);
  });

  it.each([
    ['too short', 'a'.repeat(11), /at least 12/],
    ['too long', 'a'.repeat(129), /at most 128/],
    ['with a control character', 'a'.repeat(11) + '\n', /control/],
    ['with a NUL', 'a'.repeat(11) + '\u0000', /control/],
  ])('refuses one that is %s', (_label, password, reason) => {
    expect(passwordProblem(password, ctx)).toMatch(reason);
  });

  it('refuses the username, in any case', () => {
    expect(passwordProblem('Alice@Acme.com', { username: 'alice@acme.com' })).toMatch(/username/);
    expect(passwordProblem('administrator', { username: 'administrator' })).toMatch(/username/);
  });

  it('refuses the password it replaces', () => {
    expect(passwordProblem('the same one 12', { ...ctx, current: 'the same one 12' })).toMatch(
      /different/,
    );
    expect(
      passwordProblem('another one 1234', { ...ctx, current: 'the same one 12' }),
    ).toBeUndefined();
  });
});

describe('temporary passwords', () => {
  it('are 16 characters from an alphabet without look-alikes', () => {
    for (let i = 0; i < 200; i += 1) {
      const password = generateTemporaryPassword();
      expect(password).toHaveLength(TEMPORARY_PASSWORD_LENGTH);
      expect(password).toMatch(/^[A-HJ-NP-Za-km-z2-9]+$/);
    }
  });

  it('differ every time', () => {
    const seen = new Set(Array.from({ length: 500 }, () => generateTemporaryPassword()));
    expect(seen.size).toBe(500);
  });

  it('are accepted as a password to hash and verify', async () => {
    const password = generateTemporaryPassword();
    expect(await hasher.verify(password, await hasher.hash(password))).toBe(true);
  });
});
