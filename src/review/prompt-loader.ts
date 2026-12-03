import { createHash } from 'node:crypto';
import { fetchText, DEFAULT_MAX_BYTES } from '../git/fetch-text.js';
import { TextFetchError } from '../git/errors.js';
import type { UrlPolicy } from '../git/policy.js';
import type { GitHostAdapter, RepoRef } from '../hosts/types.js';

/** What the review learned about the repo's review prompt (configuration: Review prompt). */
export type ReviewPromptResult =
  | { state: 'skipped' }
  | { state: 'loaded'; text: string; hash: string; source: 'repo' | 'external' }
  | { state: 'unreadable'; reason: string };

export interface LoadReviewPromptOptions {
  repo: RepoRef & { reviewPromptUrl?: string };
  /** The adapter of the repo's host; without `readFile` a prompt in the repo cannot be read. */
  adapter: Pick<GitHostAdapter, 'headOf' | 'readFile'> | undefined;
  policy: UrlPolicy;
  /** Replaceable in tests. */
  fetch?: typeof fetchText;
}

/**
 * Loads the review prompt of a repo. **A file in the repo is read from the tracked branch's head,
 * whatever branch the URL names and never from the PR**, so a PR cannot rewrite the instructions
 * of its own reviewer. Any other `https` URL goes through the safe fetcher. It never throws for a
 * prompt that cannot be had: that is `unreadable`, and the review goes on without it.
 */
export async function loadReviewPrompt(
  options: LoadReviewPromptOptions,
): Promise<ReviewPromptResult> {
  const { repo } = options;
  if (repo.reviewPromptUrl === undefined) return { state: 'skipped' };
  try {
    const own = fileInRepo(repo.reviewPromptUrl, repo);
    const text =
      own === undefined
        ? await externalText(repo.reviewPromptUrl, options)
        : await repoText(own, options);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > DEFAULT_MAX_BYTES) return unreadable('is larger than 64 KiB');
    if (text.trim() === '') return unreadable('is empty');
    if (text.includes('\u0000')) return unreadable('is not text');
    return {
      state: 'loaded',
      text,
      hash: createHash('sha256').update(text).digest('hex'),
      source: own === undefined ? 'external' : 'repo',
    };
  } catch (error) {
    if (error instanceof TextFetchError) return unreadable(error.message, true);
    if (error instanceof Unreadable) return unreadable(error.message);
    // Anything else (the host being down, say) is not worth failing a review for either.
    return unreadable('could not be read');
  }
}

class Unreadable extends Error {}

/** `why` finishes the sentence "The review prompt ..."; a fetcher message already is a sentence. */
function unreadable(why: string, sentence = false): ReviewPromptResult {
  return { state: 'unreadable', reason: sentence ? why : `The review prompt ${why}` };
}

async function externalText(url: string, options: LoadReviewPromptOptions): Promise<string> {
  const fetch = options.fetch ?? fetchText;
  const got = await fetch(url, {
    policy: options.policy,
  });
  return got.text;
}

async function repoText(path: string, options: LoadReviewPromptOptions): Promise<string> {
  const { adapter, repo } = options;
  if (adapter?.readFile === undefined) throw new Unreadable('cannot be read from this git host');
  const head = await adapter.headOf(repo);
  const text = await adapter.readFile(repo, path, head);
  if (text === undefined) throw new Unreadable('was not found on the tracked branch');
  return text;
}

/**
 * The path inside the repo when `url` is a page of a file of this very repo
 * (`https://host/owner/name/blob/<branch>/<path>`, or `.../raw/...`), else `undefined`.
 * The branch in the URL is ignored. A branch name may hold slashes, so when the rest starts with
 * the tracked branch that is what is taken off; otherwise the first segment is the branch.
 */
export function fileInRepo(url: string, repo: RepoRef): string | undefined {
  const mine = repoPath(repo.gitUrl);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (mine === undefined || parsed.protocol !== 'https:') return undefined;
  const parts = parsed.pathname.split('/').filter((p) => p !== '');
  const base = `${mine.owner}/${mine.name}`.toLowerCase();
  if (parsed.hostname.toLowerCase() !== mine.host) return undefined;
  if (parts.slice(0, 2).join('/').toLowerCase() !== base) return undefined;
  if (parts[2] !== 'blob' && parts[2] !== 'raw') return undefined;
  const rest = parts.slice(3).map((p) => decodeURIComponent(p));
  const branch = repo.trackedBranch.split('/');
  const hasBranch = branch.every((p, i) => rest[i] === p) && rest.length > branch.length;
  const path = rest.slice(hasBranch ? branch.length : 1).join('/');
  return path === '' || path.split('/').includes('..') ? undefined : path;
}

function repoPath(gitUrl: string): { host: string; owner: string; name: string } | undefined {
  const scp = /^[^@]+@([^:]+):(.+)$/.exec(gitUrl);
  let host: string;
  let path: string;
  if (scp?.[1] !== undefined && scp[2] !== undefined) {
    host = scp[1];
    path = scp[2];
  } else {
    try {
      const u = new URL(gitUrl);
      host = u.hostname;
      path = u.pathname;
    } catch {
      return undefined;
    }
  }
  const [owner, name] = path
    .replace(/^\/+/, '')
    .replace(/\.git$/, '')
    .split('/');
  if (owner === undefined || name === undefined || name === '') return undefined;
  return { host: host.toLowerCase(), owner, name };
}
