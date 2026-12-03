import { BlockList, isIP } from 'node:net';
import { GitUrlRejectedError, PromptUrlRejectedError } from './errors.js';
import { normalizeHost, parseGitUrl, type GitProtocol, type ParsedGitUrl } from './url.js';
import { hasWhitespaceOrControl } from '../lib/text.js';

/**
 * Where the hub may reach (architecture: Cloning, Review prompt). The operator lists the git
 * hosts it trusts; those are reachable even when they sit on a private network, as a company's
 * own GitLab does. Everything else must be on the public internet.
 */
export interface UrlPolicy {
  /** Lower-case host names (or IP literals) that repos may be cloned from. */
  readonly allowedGitHosts: readonly string[];
}

const MAX_PROMPT_URL_LENGTH = 2_048;
// Names that only resolve inside a network.
const INTERNAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
  '.lan',
];

// One list per family: a BlockList matches an IPv4 address against its IPv4-mapped IPv6 rules too,
// so the `::ffff:0:0/96` rule below would otherwise block every IPv4 address.
const internalV4 = new BlockList();
const internalV6 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  internalV4.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96], // IPv4-mapped: the IPv4 rules would apply, and no host name needs it
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32], // Teredo
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  internalV6.addSubnet(net, prefix, 'ipv6');

/** A clone URL: an allowed transport, nothing git could read as an option, and an allowed host. */
export function checkRepoUrl(
  input: string,
  policy: UrlPolicy,
  protocols?: readonly GitProtocol[],
): ParsedGitUrl {
  const parsed = parseGitUrl(input, protocols);
  assertHostAllowed(parsed.host, policy);
  return parsed;
}

export function assertHostAllowed(host: string, policy: UrlPolicy): void {
  if (!policy.allowedGitHosts.includes(host))
    throw new GitUrlRejectedError(
      `The host ${host} is not an allowed git host; an operator can add it to ALLOWED_GIT_HOSTS`,
    );
}

/**
 * An external review prompt URL: `https` only, no credentials, and a host on the public
 * internet unless it is one of the allowed git hosts. This decides what can be decided from the
 * text alone; a name that resolves to a private address is stopped by the fetcher, which
 * resolves it itself and connects to that address.
 */
export function checkPromptUrl(input: string, policy: UrlPolicy): URL {
  if (input.length === 0 || input.length > MAX_PROMPT_URL_LENGTH)
    throw new PromptUrlRejectedError('The prompt URL is empty or too long');
  if (hasWhitespaceOrControl(input))
    throw new PromptUrlRejectedError('The prompt URL contains spaces or control characters');
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new PromptUrlRejectedError('The prompt URL is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new PromptUrlRejectedError('The prompt URL must use https');
  if (url.username !== '' || url.password !== '')
    throw new PromptUrlRejectedError('The prompt URL must not contain credentials');
  const host = normalizeHost(url.hostname);
  if (host === '') throw new PromptUrlRejectedError('The prompt URL has no host');
  if (policy.allowedGitHosts.includes(host)) return url;
  if (isInternalHost(host))
    throw new PromptUrlRejectedError(
      `The prompt URL points at ${host}, which is not on the public internet`,
    );
  return url;
}

/** Whether a host name or IP literal can only mean something inside a network. */
export function isInternalHost(host: string): boolean {
  const family = isIP(host);
  if (family === 4) return internalV4.check(host, 'ipv4');
  if (family === 6) return internalV6.check(host, 'ipv6');
  // A name without a dot is resolved by a network's own search domains.
  return (
    host === 'localhost' || !host.includes('.') || INTERNAL_SUFFIXES.some((s) => host.endsWith(s))
  );
}
