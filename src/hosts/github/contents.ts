import { GitHubApiUnavailableError } from '../errors.js';

/** GitHub's contents API gives a file's text up to this size; a bigger file is not shown to the agent. */
export const MAX_FILE_BYTES = 1_000_000;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// eslint-disable-next-line no-control-regex -- the point is to match control characters
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * A repo-relative path that is safe to put in a request URL: no `..`, no leading slash, no empty
 * segment, no control characters. The path comes from scanned code, so it is untrusted.
 */
export function isSafeRepoPath(path: string): boolean {
  if (path === '' || path.length > 1_000 || path.startsWith('/') || CONTROL.test(path))
    return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

export const isCommit = (sha: string) => COMMIT.test(sha);

/**
 * The text of a file from the contents API response, or undefined when it is not a small text
 * file: a directory, a symlink, a submodule, a file too large for the API to include, or content
 * that is not valid UTF-8 (a binary).
 */
export function textOfContents(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  const file = data as { type?: unknown; size?: unknown; encoding?: unknown; content?: unknown };
  if (file.type !== 'file') return undefined;
  if (typeof file.size !== 'number' || file.size > MAX_FILE_BYTES) return undefined;
  if (file.encoding !== 'base64' || typeof file.content !== 'string')
    throw new GitHubApiUnavailableError('it answered with something unexpected');
  const bytes = Buffer.from(file.content, 'base64');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}
