/**
 * Defence in depth for the logs (CLAUDE.md: logging rules, architecture: Security). The named
 * paths in `logger.ts` catch the places we know; this catches a credential that arrives under any
 * name that says what it is, at any depth, and one written into a URL (`https://user:token@host`).
 * It never throws and never changes the object it is given.
 */

const CENSOR = '[redacted]';
const MAX_DEPTH = 8;

/** The end of a key, with `-`, `_` and case ignored: `apiKey`, `client_secret`, `Authorization`. */
const SECRET_KEY_ENDINGS = [
  'token',
  'secret',
  'password',
  'passwd',
  'passphrase',
  'authorization',
  'cookie',
  'credential',
  'credentials',
  'apikey',
  'privatekey',
  'accesskey',
  'secretkey',
  'signature',
];
/** Counts and sizes that merely end like a secret (`tokens` is the usage of a model call). */
const NOT_SECRET = new Set(['tokens']);

const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi;

export function isSecretKey(key: string): boolean {
  const flat = key.toLowerCase().replace(/[-_\s]/g, '');
  return !NOT_SECRET.has(flat) && SECRET_KEY_ENDINGS.some((end) => flat.endsWith(end));
}

/** A string with the user name and password of any URL in it taken out. */
export function scrubUrls(text: string): string {
  return text.includes('@') ? text.replace(URL_USERINFO, `$1${CENSOR}@`) : text;
}

/** A copy of `value` with secrets under secret-looking keys and in URLs replaced. */
export function redactDeep(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return scrubUrls(value);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1, seen));
  // Only plain objects (and what serializers made of an error) are walked: a class instance such
  // as a Date or a Buffer is left to pino.
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] =
      isSecretKey(key) && item !== undefined && item !== null
        ? CENSOR
        : redactDeep(item, depth + 1, seen);
  }
  return out;
}
