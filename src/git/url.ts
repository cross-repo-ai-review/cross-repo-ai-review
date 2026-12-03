import { GitUrlRejectedError } from './errors.js';
import { hasWhitespaceOrControl } from '../lib/text.js';

/** Transports a scan may use. `file` exists only so tests can clone from a local repository. */
export const GIT_PROTOCOLS = ['https', 'ssh', 'git', 'file'] as const;
export type GitProtocol = (typeof GIT_PROTOCOLS)[number];

/** What a production caller allows: no plain `http`, no local paths, no helper transports. */
export const DEFAULT_PROTOCOLS: readonly GitProtocol[] = ['https', 'ssh', 'git'];

const MAX_URL_LENGTH = 2_048;
// scp-like `git@github.com:acme/host.git`. The user part is required, so `host:dir` stays a path.
const SCP_LIKE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._~/-]+$/;
// A branch, tag or commit. No leading `-` (option injection), no `..`, no shell or revision syntax.
const REF = /^[A-Za-z0-9][A-Za-z0-9._/@+-]{0,254}$/;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export interface ParsedGitUrl {
  /** The URL exactly as git will receive it. */
  url: string;
  protocol: GitProtocol;
  /** The lower-case host, without a trailing dot, which the host allow-list is checked against. */
  host: string;
  /** Repository name without `.git`, for a default repo id. */
  name: string;
}

/**
 * Whether an input names a remote repository rather than a local path. Only decides which
 * path to take; `parseGitUrl` decides whether the URL may be used.
 */
export function looksLikeGitUrl(input: string): boolean {
  return (
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(input) || SCP_LIKE.test(input) || /^[a-z]+::/.test(input)
  );
}

/** Splits `url#ref` into its parts; the ref is optional. */
export function splitRef(input: string): { url: string; ref?: string } {
  const at = input.indexOf('#');
  if (at === -1) return { url: input };
  return { url: input.slice(0, at), ref: input.slice(at + 1) };
}

/**
 * Accepts only URLs of an allowed transport, with no embedded credentials and nothing git
 * could read as an option or a helper (`ext::`, `--upload-pack=...`).
 */
export function parseGitUrl(
  input: string,
  allowed: readonly GitProtocol[] = DEFAULT_PROTOCOLS,
): ParsedGitUrl {
  if (input.length === 0 || input.length > MAX_URL_LENGTH)
    throw new GitUrlRejectedError('The repository URL is empty or too long');
  if (hasWhitespaceOrControl(input) || input.startsWith('-'))
    throw new GitUrlRejectedError(
      'The repository URL contains spaces, control characters or a leading "-"',
    );

  if (SCP_LIKE.test(input)) {
    requireAllowed('ssh', allowed);
    return {
      url: input,
      protocol: 'ssh',
      host: normalizeHost(input.slice(input.indexOf('@') + 1, input.indexOf(':'))),
      name: nameOf(input.slice(input.indexOf(':') + 1)),
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new GitUrlRejectedError('The repository must be an https, ssh or git URL');
  }
  const protocol = parsed.protocol.slice(0, -1);
  if (!isProtocol(protocol))
    throw new GitUrlRejectedError(`The ${protocol} transport is not allowed`);
  requireAllowed(protocol, allowed);
  if (protocol !== 'file' && parsed.hostname === '')
    throw new GitUrlRejectedError('The repository URL has no host');
  // A password in a URL ends up in logs and process lists; credentials come from git's helpers.
  if (parsed.password !== '' || (protocol !== 'ssh' && parsed.username !== ''))
    throw new GitUrlRejectedError('The repository URL must not contain credentials');
  return {
    url: input,
    protocol,
    host: normalizeHost(parsed.hostname),
    name: nameOf(parsed.pathname),
  };
}

/** Lower case, without brackets around an IPv6 literal or the trailing dot of a rooted name. */
export function normalizeHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

/** A branch, tag or full commit; anything else could be read by git as an option or revision. */
export function parseRef(ref: string): { ref: string; commit: boolean } {
  if (!REF.test(ref) || ref.includes('..') || ref.endsWith('/') || ref.endsWith('.lock'))
    throw new GitUrlRejectedError('The ref must be a plain branch, tag or full commit id');
  return { ref, commit: COMMIT.test(ref) };
}

function isProtocol(value: string): value is GitProtocol {
  return (GIT_PROTOCOLS as readonly string[]).includes(value);
}

function requireAllowed(protocol: GitProtocol, allowed: readonly GitProtocol[]): void {
  if (!allowed.includes(protocol))
    throw new GitUrlRejectedError(`The ${protocol} transport is not allowed`);
}

function nameOf(path: string): string {
  const last =
    path
      .split('/')
      .filter((s) => s !== '')
      .at(-1) ?? 'repo';
  return last.replace(/\.git$/, '') || 'repo';
}
