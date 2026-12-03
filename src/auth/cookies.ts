// RFC 6265 tokens and cookie-octets; anything else is not ours to read or write.
const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/;

/**
 * The cookies of a request. A name that appears twice is dropped altogether: which one is meant
 * is not knowable, and a second copy is how a cookie set from elsewhere would shadow ours.
 */
export function parseCookies(header: string | undefined): Map<string, string> {
  const found = new Map<string, string>();
  const repeated = new Set<string>();
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at < 1) continue;
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (!NAME.test(name) || !VALUE.test(value)) continue;
    if (found.has(name)) repeated.add(name);
    found.set(name, value);
  }
  for (const name of repeated) found.delete(name);
  return found;
}

export interface CookieOptions {
  /** Seconds the browser keeps it. */
  maxAgeSeconds: number;
  /** Only sent over https. The `__Host-` prefix (which needs it) is added by `cookieName`. */
  secure: boolean;
}

/** `__Host-` makes a browser refuse the cookie unless it is Secure, Path=/ and has no Domain. */
export function cookieName(base: string, secure: boolean): string {
  return secure ? `__Host-${base}` : base;
}

/** A cookie that scripts cannot read, is not sent on cross-site requests other than plain links, and covers the whole site. */
export function serializeCookie(name: string, value: string, options: CookieOptions): string {
  if (!NAME.test(name) || !VALUE.test(value)) throw new TypeError('not a valid cookie');
  return [
    `${name}=${value}`,
    `Max-Age=${String(Math.max(0, Math.floor(options.maxAgeSeconds)))}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    ...(options.secure ? ['Secure'] : []),
  ].join('; ');
}

export function clearedCookie(name: string, secure: boolean): string {
  return serializeCookie(name, '', { maxAgeSeconds: 0, secure });
}
