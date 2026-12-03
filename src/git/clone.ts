import { execFile, type ChildProcess } from 'node:child_process';
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  GitCloneFailedError,
  GitCloneTimeoutError,
  GitRepoTooLargeError,
  GitUrlRejectedError,
} from './errors.js';
import type { CloneCredentials } from '../hosts/types.js';
import { checkRepoUrl, type UrlPolicy } from './policy.js';
import { DEFAULT_PROTOCOLS, parseGitUrl, parseRef, type GitProtocol } from './url.js';
import { hasWhitespaceOrControl } from '../lib/text.js';

export interface CloneOptions {
  url: string;
  /** A branch, tag or full commit id. Defaults to the remote's default branch. */
  ref?: string;
  /** Largest working tree plus `.git`, in bytes. Defaults to 500 MB. */
  maxBytes?: number;
  /** Time for the whole clone. Defaults to two minutes. */
  timeoutMs?: number;
  /** Where the private temp directory is created. Defaults to the system temp directory. */
  parentDir?: string;
  /** Transports to allow. Defaults to https, ssh and git; tests add `file`. */
  allowedProtocols?: readonly GitProtocol[];
  /** The hosts that may be cloned from; when set, any other host is refused before git runs. */
  policy?: UrlPolicy;
  /** A short-lived token for this URL's origin. Given to git through its environment only. */
  credentials?: CloneCredentials;
}

export interface Checkout {
  /** The checked-out repository; read it with `openRepo`. */
  dir: string;
  /** The commit that was checked out. */
  sha: string;
  /** The branch, when a branch was checked out. */
  branch?: string;
  /** The URL that was cloned. */
  url: string;
  /** Deletes the clone. Safe to call twice. */
  dispose: () => Promise<void>;
}

export const DEFAULT_MAX_BYTES = 500 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 120_000;
const POLL_MS = 1_000;
const STDERR_LIMIT = 400;

// git gets only what it needs to reach the network and the user's own credential helpers;
// nothing else from the hub's environment (tokens, database URLs) is handed to it.
const PASSED_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'SSH_AUTH_SOCK',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'GIT_SSH_COMMAND',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
] as const;

/**
 * Shallow-clones one branch, tag or commit into a private temp directory (architecture: Initial
 * scan). The repository is untrusted: nothing in it is run, so hooks, filters, submodules and
 * LFS downloads are off, only allowed transports are used, and the clone is size- and
 * time-limited. The caller must `dispose()` the result; failed clones clean up after themselves.
 */
export async function cloneRepo(options: CloneOptions): Promise<Checkout> {
  const protocols = options.allowedProtocols ?? DEFAULT_PROTOCOLS;
  const { url } =
    options.policy === undefined
      ? parseGitUrl(options.url, protocols)
      : checkRepoUrl(options.url, options.policy, protocols);
  const target = options.ref === undefined ? undefined : parseRef(options.ref);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(maxBytes) || maxBytes < 1 || !Number.isFinite(timeoutMs) || timeoutMs < 1)
    throw new GitUrlRejectedError('maxBytes and timeoutMs must be positive');

  const root = await mkdtemp(path.join(options.parentDir ?? tmpdir(), 'crr-clone-'));
  const dir = path.join(root, 'repo');
  const dispose = () => rm(root, { recursive: true, force: true });
  const run = new GitRun(
    protocols,
    Date.now() + timeoutMs,
    timeoutMs,
    url,
    dir,
    maxBytes,
    options.credentials,
  );
  try {
    if (target?.commit === true) {
      // A commit cannot be passed to `clone --branch`, so fetch exactly that commit.
      await run.git(['init', '--quiet', '--template=', '--', dir]);
      await run.git([
        '-C',
        dir,
        'fetch',
        '--quiet',
        '--depth',
        '1',
        '--no-tags',
        '--',
        url,
        target.ref,
      ]);
      await run.git(['-C', dir, 'checkout', '--quiet', '--detach', 'FETCH_HEAD']);
    } else {
      await run.git([
        'clone',
        '--quiet',
        '--depth',
        '1',
        '--single-branch',
        '--no-tags',
        '--no-recurse-submodules',
        '--template=',
        ...(target === undefined ? [] : ['--branch', target.ref]),
        '--',
        url,
        dir,
      ]);
    }
    await run.checkSize();
    const sha = (await run.git(['-C', dir, 'rev-parse', 'HEAD'])).trim();
    const head = (await run.git(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    return { dir, sha, ...(head === 'HEAD' ? {} : { branch: head }), url, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** One clone's git invocations, sharing a deadline and a size limit. */
class GitRun {
  private readonly hardening: string[];
  private readonly env: NodeJS.ProcessEnv;
  /** Everything that must never appear in an error: the token and its encoded forms. */
  private readonly secrets: readonly string[];

  constructor(
    protocols: readonly GitProtocol[],
    private readonly deadline: number,
    private readonly timeoutMs: number,
    private readonly url: string,
    private readonly dir: string,
    private readonly maxBytes: number,
    credentials?: CloneCredentials,
  ) {
    const auth = credentials === undefined ? undefined : credentialEnv(url, credentials);
    this.secrets = credentials === undefined ? [] : secretsOf(credentials);
    this.hardening = [
      // Hooks never run; core.hooksPath overrides the user's own configuration too.
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      // Symlinks are written as plain files, so nothing in the checkout points outside it.
      '-c',
      'core.symlinks=false',
      '-c',
      'core.protectNTFS=true',
      '-c',
      'core.protectHFS=true',
      // Reject malformed objects instead of storing them.
      '-c',
      'transfer.fsckObjects=true',
      '-c',
      'submodule.recurse=false',
      '-c',
      'filter.lfs.smudge=',
      '-c',
      'filter.lfs.process=',
      '-c',
      'filter.lfs.required=false',
      '-c',
      'advice.detachedHead=false',
      '-c',
      'protocol.allow=never',
      ...protocols.flatMap((p) => ['-c', `protocol.${p}.allow=always`]),
    ];
    this.env = {
      ...Object.fromEntries(
        PASSED_ENV.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]])),
      ),
      GIT_TERMINAL_PROMPT: '0',
      GIT_LFS_SKIP_SMUDGE: '1',
      GIT_ALLOW_PROTOCOL: protocols.join(':'),
      GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
      ...auth,
    };
  }

  /** Runs git; kills it when the deadline passes or the clone outgrows the size limit. */
  async git(args: string[]): Promise<string> {
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) throw new GitCloneTimeoutError(this.url, this.timeoutMs);
    // Set from the timer below, which TypeScript's flow analysis cannot see.
    const state = { tooLarge: false };
    let child: ChildProcess | undefined;
    const watch = setInterval(() => {
      void dirSize(this.dir).then((bytes) => {
        if (bytes > this.maxBytes) {
          state.tooLarge = true;
          child?.kill('SIGKILL');
        }
      });
    }, POLL_MS);
    try {
      return await new Promise<string>((resolve, reject) => {
        child = execFile(
          'git',
          [...this.hardening, ...args],
          {
            env: this.env,
            timeout: remaining,
            killSignal: 'SIGKILL',
            maxBuffer: 1024 * 1024,
            windowsHide: true,
          },
          (error, stdout, stderr) => {
            if (error === null) resolve(stdout);
            else
              reject(
                new GitProcessError(
                  scrub(stderr, this.secrets),
                  error.killed === true,
                  // Node's error message repeats git's stderr, so it is rebuilt from the scrubbed text
                  // rather than chained: anything that logs a cause chain would print the token.
                  new Error(scrub(error.message, this.secrets)),
                ),
              );
          },
        );
      });
    } catch (error) {
      if (state.tooLarge) throw new GitRepoTooLargeError(this.url, this.maxBytes);
      if (error instanceof GitProcessError && error.killed)
        throw new GitCloneTimeoutError(this.url, this.timeoutMs);
      throw new GitCloneFailedError(
        this.url,
        trim(error instanceof GitProcessError ? error.stderr : ''),
        { cause: error },
      );
    } finally {
      clearInterval(watch);
    }
  }

  /** The final check, for clones that finished between two polls. */
  async checkSize(): Promise<void> {
    if ((await dirSize(this.dir)) > this.maxBytes)
      throw new GitRepoTooLargeError(this.url, this.maxBytes);
  }
}

/** Bytes of all regular files under a directory; symlinks are not followed. */
export async function dirSize(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0; // Not created yet, or already gone.
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else if (entry.isFile()) total += (await lstat(full).catch(() => undefined))?.size ?? 0;
  }
  return total;
}

/** A git process that exited with an error, or was killed by the deadline or the size limit. */
class GitProcessError extends Error {
  constructor(
    readonly stderr: string,
    readonly killed: boolean,
    cause: Error,
  ) {
    super('git failed', { cause });
  }
}

function trim(stderr: string): string {
  const flat = stderr.replace(/\s+/g, ' ').trim();
  return flat.length > STDERR_LIMIT ? `${flat.slice(0, STDERR_LIMIT)}…` : flat;
}

/**
 * git's environment for a credentialed clone. The token goes in as configuration for requests to
 * one https origin only: not in the URL (it would show in logs and process lists), not in an
 * argument (the process list again), and not written to `.git/config`. git sends the header
 * only for URLs under `origin`, so a redirect to another host does not get it.
 */
export function credentialEnv(url: string, credentials: CloneCredentials): Record<string, string> {
  const { origin, username, token } = credentials;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new GitUrlRejectedError('Credentials can only be used with an https URL');
  }
  if (target.origin !== origin || !origin.startsWith('https://'))
    throw new GitUrlRejectedError('The credentials are not for this URL’s host');
  if (
    username === '' ||
    username.includes(':') ||
    hasWhitespaceOrControl(username) ||
    token === '' ||
    hasWhitespaceOrControl(token)
  )
    throw new GitUrlRejectedError('The credentials contain characters that cannot be sent');
  const basic = Buffer.from(`${username}:${token}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${origin}/.extraheader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

function secretsOf(credentials: CloneCredentials): string[] {
  const basic = Buffer.from(`${credentials.username}:${credentials.token}`).toString('base64');
  return [credentials.token, basic];
}

/** Replaces every secret in a piece of git's output. */
export function scrub(text: string, secrets: readonly string[]): string {
  return secrets.reduce(
    (out, secret) => (secret === '' ? out : out.split(secret).join('***')),
    text,
  );
}
