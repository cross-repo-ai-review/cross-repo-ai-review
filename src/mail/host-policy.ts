import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { MailSendError } from './types.js';

// A hostname: labels of letters, digits and hyphens, none starting or ending with a hyphen. No
// scheme, port, path or credentials: the admin gives a host, not a URL.
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export function isValidMailHost(host: string): boolean {
  return isIP(host) !== 0 || HOSTNAME.test(host);
}

/** True for the machine the hub runs on, the only place a connection without encryption is allowed. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h === '::1' || h === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/**
 * Addresses that can only be an attack on the host or its cloud account: link-local (which holds the
 * metadata service of AWS, GCP and Azure at 169.254.169.254, and AWS's IPv6 form), "this host", and
 * Alibaba's metadata address. Private addresses are allowed: an internal mail relay is normal.
 */
export function isBlockedMailAddress(address: string): boolean {
  const a = address.toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (mapped?.[1] !== undefined) return isBlockedMailAddress(mapped[1]);
  if (isIP(a) === 4) {
    return a.startsWith('169.254.') || a.startsWith('0.') || a === '100.100.100.200';
  }
  return (
    a === '::' || a === 'fd00:ec2::254' || /^fe[89ab][0-9a-f]:/.test(a) // fe80::/10
  );
}

/**
 * A private-network address (RFC 1918 and IPv6 unique-local) or this machine. The only places a
 * connection without encryption can go, and only after an admin acknowledges it.
 */
export function isPrivateMailAddress(address: string): boolean {
  const a = address.toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (mapped?.[1] !== undefined) return isPrivateMailAddress(mapped[1]);
  if (isIP(a) === 4) {
    const [first = 0, second = 0] = a.split('.').map(Number);
    return (
      first === 10 ||
      first === 127 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    );
  }
  return a === '::1' || /^f[cd][0-9a-f]{2}:/.test(a); // fc00::/7
}

export type Resolver = (host: string) => Promise<string[]>;

export const resolveWithDns: Resolver = async (host) =>
  (await lookup(host, { all: true, order: 'verbatim' })).map((entry) => entry.address);

/** The most addresses tried for one name; a name with more is cut off, in the order resolved. */
const MAX_ADDRESSES = 4;

/**
 * The addresses to connect to, in the order to try them: IPv4 first (a mail server on this machine
 * or behind a typical relay is far more often reachable that way, and `localhost` resolves to
 * `::1` before `127.0.0.1` on many systems), then IPv6. The name is resolved here and every address
 * is checked, and the connection is made to an address (with the name kept for the certificate
 * check), so a name that changes its answer between the check and the connection cannot reach a
 * blocked address. One blocked address refuses the whole name.
 */
export async function resolveMailAddresses(
  host: string,
  resolve: Resolver = resolveWithDns,
): Promise<string[]> {
  const addresses = isIP(host) !== 0 ? [host] : await resolve(host).catch(() => []);
  if (addresses.length === 0)
    throw new MailSendError({
      code: 'MAIL_CONNECTION_FAILED',
      message: `The mail server name "${host}" does not resolve to an address`,
    });
  if (addresses.some(isBlockedMailAddress))
    throw new MailSendError({
      code: 'MAIL_HOST_NOT_ALLOWED',
      message:
        'That mail server address is not allowed (link-local and metadata addresses are refused)',
    });
  const ipv4 = addresses.filter((a) => isIP(a) === 4);
  const rest = addresses.filter((a) => isIP(a) !== 4);
  return [...ipv4, ...rest].slice(0, MAX_ADDRESSES);
}
