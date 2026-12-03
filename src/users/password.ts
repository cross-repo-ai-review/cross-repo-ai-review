import { randomBytes, randomInt, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';

// Passwords are hashed with scrypt from Node's `crypto` (see Security, Sign-in). The cost is stored
// with each hash, so it can be raised later: an old hash still verifies and is rehashed at the
// person's next sign-in.
export interface ScryptCost {
  /** CPU and memory cost, a power of two. */
  N: number;
  r: number;
  p: number;
}

/** OWASP's minimum for scrypt: 128 MiB and about a tenth of a second per hash. */
export const DEFAULT_COST: ScryptCost = { N: 2 ** 17, r: 8, p: 1 };

const KEY_BYTES = 64;
const SALT_BYTES = 16;
/** A stored hash asking for more than this is not one of ours (and would exhaust memory). */
const MAX_N = 2 ** 20;
const PREFIX = 'scrypt';

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

const derive = (password: string, salt: Buffer, cost: ScryptCost): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const options: ScryptOptions = {
      N: cost.N,
      r: cost.r,
      p: cost.p,
      maxmem: 256 * cost.N * cost.r,
    };
    // NFKC so the same password typed on another keyboard or system compares equal.
    scrypt(password.normalize('NFKC'), salt, KEY_BYTES, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  /** True when `password` is the one `stored` was made from. A malformed `stored` is false. */
  verify(password: string, stored: string): Promise<boolean>;
  /** True when `stored` was made with a lower cost than the hasher's. */
  needsRehash(stored: string): boolean;
}

export function createPasswordHasher(cost: ScryptCost = DEFAULT_COST): PasswordHasher {
  return {
    async hash(password) {
      const salt = randomBytes(SALT_BYTES);
      const key = await derive(password, salt, cost);
      return [PREFIX, cost.N, cost.r, cost.p, salt.toString('base64'), key.toString('base64')].join(
        '$',
      );
    },

    async verify(password, stored) {
      const parsed = parse(stored);
      if (parsed === undefined) return false;
      const key = await derive(password, parsed.salt, parsed.cost);
      return key.length === parsed.key.length && timingSafeEqual(key, parsed.key);
    },

    needsRehash(stored) {
      const parsed = parse(stored);
      return (
        parsed === undefined ||
        parsed.cost.N < cost.N ||
        parsed.cost.r < cost.r ||
        parsed.cost.p < cost.p
      );
    },
  };
}

function parse(stored: string): { cost: ScryptCost; salt: Buffer; key: Buffer } | undefined {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== PREFIX) return undefined;
  const [, n, r, p, salt, key] = parts as [string, string, string, string, string, string];
  const cost = { N: Number(n), r: Number(r), p: Number(p) };
  const valid =
    Number.isInteger(cost.N) &&
    cost.N >= 2 &&
    cost.N <= MAX_N &&
    (cost.N & (cost.N - 1)) === 0 &&
    Number.isInteger(cost.r) &&
    cost.r >= 1 &&
    cost.r <= 32 &&
    Number.isInteger(cost.p) &&
    cost.p >= 1 &&
    cost.p <= 16;
  if (!valid) return undefined;
  return { cost, salt: Buffer.from(salt, 'base64'), key: Buffer.from(key, 'base64') };
}

/**
 * Why `password` may not be chosen, or `undefined` when it may. Length and not being obvious are
 * the rules (current NIST guidance); there are no composition rules. `current` is the password
 * being replaced.
 */
export function passwordProblem(
  password: string,
  context: { username: string; current?: string },
): string | undefined {
  const characters = Array.from(password);
  const length = characters.length;
  if (length < PASSWORD_MIN_LENGTH) return `use at least ${String(PASSWORD_MIN_LENGTH)} characters`;
  if (length > PASSWORD_MAX_LENGTH) return `use at most ${String(PASSWORD_MAX_LENGTH)} characters`;
  if (characters.some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f))
    return 'do not use control characters';
  if (password.normalize('NFKC').toLowerCase() === context.username.toLowerCase())
    return 'do not use your username';
  if (context.current !== undefined && password === context.current)
    return 'choose a password different from the current one';
  return undefined;
}

// No 0, O, 1, l, I: a password read from an email is typed by hand.
const TEMPORARY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export const TEMPORARY_PASSWORD_LENGTH = 16;

/** A random temporary password, about 93 bits. */
export function generateTemporaryPassword(): string {
  let password = '';
  for (let i = 0; i < TEMPORARY_PASSWORD_LENGTH; i += 1)
    password += TEMPORARY_ALPHABET.charAt(randomInt(TEMPORARY_ALPHABET.length));
  return password;
}
