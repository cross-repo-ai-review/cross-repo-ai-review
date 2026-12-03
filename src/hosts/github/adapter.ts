import { createHash } from 'node:crypto';
import { createAppAuth, type InstallationAuthOptions } from '@octokit/auth-app';
import { request } from '@octokit/request';
import { parseRef } from '../../git/url.js';
import { loadGitHubApp } from '../../secrets/github-app.js';
import type { SecretStore } from '../../secrets/store.js';
import {
  GitHubApiUnavailableError,
  GitHubAppAuthFailedError,
  GitHubAppNotInstalledError,
  GitHubAppRequiredError,
  GitHubBranchNotFoundError,
  GitHubFileNotFoundError,
  GitHubUserNotFoundError,
} from '../errors.js';
import type { CloneAccess, GitHostAdapter, RepoPermission, RepoRef } from '../types.js';
import { isCommit, isSafeRepoPath, textOfContents } from './contents.js';
import { limited, retryAtOf, statusOf } from './http.js';
import { GitHubPublisher } from './publisher.js';
import { parseGitHubRepoUrl, type GitHubRepo } from './url.js';

const DEFAULT_API_URL = 'https://api.github.com';
const DEFAULT_CREDENTIALS_TTL_MS = 60_000;
const DEFAULT_INSTALLATION_TTL_MS = 60 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
/**
 * A token with less than this left is replaced. The auth library keeps a token for a fixed 59
 * minutes without looking at when GitHub says it expires, and a clone may run for minutes.
 */
const MIN_TOKEN_LIFE_MS = 10 * 60_000;
/** Branch heads remembered for conditional requests. */
const MAX_KNOWN_HEADS = 20_000;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A GitHub login: letters, digits and hyphens, up to 39, and a bot's name ends in `[bot]`. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
/** Clones need to read code and nothing else (architecture: GitHub access). */
const READ_ONLY: Record<string, string> = { contents: 'read', metadata: 'read' };
/**
 * Comments need Pull requests write, and no Contents write: the reviewer can never push code or
 * merge. A token of this kind is minted only to post, never for a clone.
 */
const COMMENTING: Record<string, string> = { pull_requests: 'write', metadata: 'read' };
/** The check run needs Checks write and nothing else, in a token of its own. */
const CHECKING: Record<string, string> = { checks: 'write', metadata: 'read' };
/** What each kind of write token is for, as the permission an owner has to accept. */
export const WRITE_SCOPES = {
  comments: { permissions: COMMENTING, grant: 'Pull requests: write' },
  checks: { permissions: CHECKING, grant: 'Checks: write' },
} as const;
export type WriteScope = keyof typeof WRITE_SCOPES;

/** What `checkApp` found out about the App. */
export interface GitHubAppCheck {
  app: { slug: string; name: string };
  /** The accounts that installed the App, and whether it sees all their repos or chosen ones (first 100). */
  installations: { account: string; accountType: string; repositories: 'all' | 'selected' }[];
  /** `owner/name` of the repo the App was shown to be able to read, when one was asked for. */
  repo?: string;
}

export interface GitHubAdapterOptions {
  /** Where the App's private key is kept (encrypted). */
  secrets: SecretStore;
  /** `https://api.github.com`, or a GitHub Enterprise Server's `https://host/api/v3`. */
  apiUrl?: string;
  /** The host repos are cloned from, when it is not what `apiUrl` implies. */
  webHost?: string;
  /** How long the loaded App credentials are reused, so a replaced key takes effect within it. */
  credentialsTtlMs?: number;
  installationTtlMs?: number;
  requestTimeoutMs?: number;
  now?: () => number;
}

interface App {
  appId: number;
  /** The App's bot account, such as `my-app[bot]`; looked up once, when posting first needs it. */
  botLogin?: string;
  /** Identifies the credentials, so a replaced key starts with a clean token cache. */
  id: string;
  auth: ReturnType<typeof createAppAuth>;
}

type Where = 'installation' | 'token' | 'write-token' | 'ref' | 'file' | 'app' | 'permission';

/**
 * Reads GitHub repos as a GitHub App (architecture: GitHub access). For each clone it asks
 * GitHub for an installation token that is valid for an hour, covers only the repo being scanned
 * and grants only read access to its contents. The token lives in memory until shortly before it
 * expires; it is never stored, logged or put in an error. With no App stored, repos are cloned
 * anonymously, which works for public ones.
 */
/** The host repos are cloned from for an API URL: github.com for GitHub's own, else the server's host. */
export function webHostOf(apiUrl: string): string {
  const host = new URL(apiUrl).hostname.toLowerCase();
  return host === 'api.github.com' ? 'github.com' : host;
}

export class GitHubAdapter implements GitHostAdapter {
  readonly id = 'github';
  /** The host repos are cloned from: `github.com`, or the Enterprise Server's own host. */
  readonly webHost: string;
  /** Posts reviews as the App (architecture: Merge gate, What the PR shows). */
  readonly publisher: GitHubPublisher;
  private readonly req: typeof request;
  private readonly secrets: SecretStore;
  private readonly credentialsTtlMs: number;
  private readonly installationTtlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private loaded: { at: number; app: Promise<App | undefined> } | undefined;
  private current: App | undefined;
  private readonly installations = new Map<string, { id: number; at: number }>();
  /**
   * The last answer for each branch head, with its ETag. Asked again with `If-None-Match`, GitHub
   * answers 304 when the branch has not moved, and a 304 does not count against the rate limit, so
   * polling every tracked repo costs nothing while nothing is pushed (the GitHub load check).
   */
  private readonly heads = new Map<string, { etag: string; sha: string }>();

  constructor(options: GitHubAdapterOptions) {
    const apiUrl = options.apiUrl ?? DEFAULT_API_URL;
    this.webHost = options.webHost ?? webHostOf(apiUrl);
    this.req = request.defaults({ baseUrl: apiUrl });
    this.secrets = options.secrets;
    this.credentialsTtlMs = options.credentialsTtlMs ?? DEFAULT_CREDENTIALS_TTL_MS;
    this.installationTtlMs = options.installationTtlMs ?? DEFAULT_INSTALLATION_TTL_MS;
    this.timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.publisher = new GitHubPublisher(this, this.req, this.timeoutMs);
  }

  /**
   * A short-lived token for one write purpose on this one repo, and the App's id (to recognise its
   * own comments and check runs). Each purpose has a token of its own with only the permission it
   * needs. Needs the App: unlike a clone, posting cannot be anonymous.
   */
  async writeAccess(
    repo: RepoRef,
    scope: WriteScope,
  ): Promise<{ token: string; appId: number; botLogin: string; target: GitHubRepo }> {
    const target = parseGitHubRepoUrl(repo.gitUrl, this.webHost);
    const app = await this.app();
    if (app === undefined) throw new GitHubAppRequiredError();
    const { permissions, grant } = WRITE_SCOPES[scope];
    const token = await this.installationToken(app, target, permissions, grant);
    return { token, appId: app.appId, botLogin: await this.botLogin(app, target), target };
  }

  /**
   * Review comments carry no `performed_via_github_app` (GitHub sets it on conversation comments
   * only), so the author is all that says a review comment is ours: the App's bot account.
   */
  private async botLogin(app: App, target: GitHubRepo): Promise<string> {
    if (app.botLogin !== undefined) return app.botLogin;
    let jwt: string;
    try {
      jwt = (await app.auth({ type: 'app' })).token;
    } catch {
      throw new GitHubAppAuthFailedError('the private key could not be used to sign a request');
    }
    const response = await this.call('installation', target, 'GET /app', {
      headers: { authorization: `bearer ${jwt}` },
    });
    const slug = (response.data as { slug?: unknown }).slug;
    if (typeof slug !== 'string' || slug === '')
      throw new GitHubApiUnavailableError('it answered with something unexpected');
    app.botLogin = `${slug}[bot]`;
    return app.botLogin;
  }

  /**
   * Signs in as the App and says who it is and where it is installed, for the admin's "test the
   * connection". With a repo URL it also proves the App can read that repo. Credentials are loaded
   * afresh, so a key saved a moment ago is the one that is tested. Throws our own errors, whose
   * messages say what to check.
   */
  async checkApp(gitUrl?: string): Promise<GitHubAppCheck> {
    const target = gitUrl === undefined ? undefined : parseGitHubRepoUrl(gitUrl, this.webHost);
    const app = await this.app(true);
    if (app === undefined) throw new GitHubAppRequiredError();
    let jwt: string;
    try {
      jwt = (await app.auth({ type: 'app' })).token;
    } catch {
      throw new GitHubAppAuthFailedError('the private key could not be used to sign a request');
    }
    const headers = { authorization: `bearer ${jwt}` };
    const me = (await this.call('app', undefined, 'GET /app', { headers })).data as {
      slug?: unknown;
      name?: unknown;
    };
    if (typeof me.slug !== 'string' || me.slug === '')
      throw new GitHubApiUnavailableError('it answered with something unexpected');
    const listed = (
      await this.call('app', undefined, 'GET /app/installations', { per_page: 100, headers })
    ).data;
    const installations = (Array.isArray(listed) ? listed : []).flatMap((item: unknown) => {
      const { account, repository_selection: selection } = item as {
        account?: { login?: unknown; type?: unknown } | null;
        repository_selection?: unknown;
      };
      return typeof account?.login === 'string'
        ? [
            {
              account: account.login,
              accountType: typeof account.type === 'string' ? account.type : 'Unknown',
              repositories: selection === 'all' ? ('all' as const) : ('selected' as const),
            },
          ]
        : [];
    });
    // A token that covers this one repo is the same thing a clone needs.
    if (target !== undefined) await this.installationToken(app, target);
    return {
      app: { slug: me.slug, name: typeof me.name === 'string' ? me.name : me.slug },
      installations,
      ...(target !== undefined && { repo: `${target.owner}/${target.repo}` }),
    };
  }

  assertRepoUrl(gitUrl: string): void {
    parseGitHubRepoUrl(gitUrl, this.webHost);
  }

  async cloneAccess(repo: RepoRef): Promise<CloneAccess> {
    const { owner, repo: name } = parseGitHubRepoUrl(repo.gitUrl, this.webHost);
    const origin = `https://${this.webHost}`;
    const url = `${origin}/${owner}/${name}.git`;
    const app = await this.app();
    if (app === undefined) return { url };
    const token = await this.installationToken(app, { owner, repo: name });
    return { url, credentials: { origin, username: 'x-access-token', token } };
  }

  async headOf(repo: RepoRef): Promise<string> {
    const target = parseGitHubRepoUrl(repo.gitUrl, this.webHost);
    // Interpolated into the request path, so it must be a plain branch name.
    const { ref: branch } = parseRef(repo.trackedBranch);
    const app = await this.app();
    const token = app === undefined ? undefined : await this.installationToken(app, target);
    const key = `${target.owner}/${target.repo}#${branch}`;
    const known = this.heads.get(key);
    let response: { data: unknown; headers?: Record<string, string | number | undefined> };
    try {
      response = await this.req('GET /repos/{owner}/{repo}/git/ref/heads/{+branch}', {
        owner: target.owner,
        repo: target.repo,
        branch,
        headers: {
          ...(token !== undefined && { authorization: `token ${token}` }),
          ...(known !== undefined && { 'if-none-match': known.etag }),
        },
        request: { signal: AbortSignal.timeout(this.timeoutMs) },
      });
    } catch (error) {
      // Not modified: the branch is where it was, and the answer cost no rate limit.
      if (known !== undefined && statusOf(error) === 304) return known.sha;
      throw this.failure(error, 'ref', target, branch);
    }
    const sha = (response.data as { object?: { sha?: unknown } }).object?.sha;
    if (typeof sha !== 'string' || !COMMIT.test(sha))
      throw new GitHubApiUnavailableError('it answered with something unexpected');
    const etag = response.headers?.etag;
    if (typeof etag === 'string') {
      // Bounded by the tracked repos; a hub with more starts again rather than growing without end.
      if (this.heads.size >= MAX_KNOWN_HEADS) this.heads.clear();
      this.heads.set(key, { etag, sha });
    }
    return sha;
  }

  async readFile(repo: RepoRef, path: string, commitSha: string): Promise<string | undefined> {
    if (!isSafeRepoPath(path) || !isCommit(commitSha)) return undefined;
    const target = parseGitHubRepoUrl(repo.gitUrl, this.webHost);
    const app = await this.app();
    const token = app === undefined ? undefined : await this.installationToken(app, target);
    try {
      const response = await this.call(
        'file',
        target,
        'GET /repos/{owner}/{repo}/contents/{+path}',
        {
          owner: target.owner,
          repo: target.repo,
          path,
          ref: commitSha,
          ...(token !== undefined && { headers: { authorization: `token ${token}` } }),
        },
      );
      return textOfContents(response.data);
    } catch (error) {
      if (error instanceof GitHubFileNotFoundError) return undefined;
      throw error;
    }
  }

  async permissionOf(repo: RepoRef, login: string): Promise<RepoPermission> {
    // A login is put into the path, so only what GitHub allows in one is let through. Anything else
    // cannot be a person, and is no access.
    if (!LOGIN.test(login)) return 'none';
    const target = parseGitHubRepoUrl(repo.gitUrl, this.webHost);
    const app = await this.app();
    const token = app === undefined ? undefined : await this.installationToken(app, target);
    try {
      const response = await this.call(
        'permission',
        target,
        'GET /repos/{owner}/{repo}/collaborators/{username}/permission',
        {
          owner: target.owner,
          repo: target.repo,
          username: login,
          ...(token !== undefined && { headers: { authorization: `token ${token}` } }),
        },
      );
      // `permission` is the four-level answer (maintain counts as write, triage as read); the finer
      // `role_name` is not needed here.
      const given = (response.data as { permission?: unknown } | null)?.permission;
      return given === 'admin' || given === 'write' || given === 'read' ? given : 'none';
    } catch (error) {
      if (error instanceof GitHubUserNotFoundError) return 'none';
      throw error;
    }
  }

  /** The App to act as, or undefined when none is stored. Credentials are reloaded after the TTL. */
  private app(fresh = false): Promise<App | undefined> {
    const now = this.now();
    if (!fresh && this.loaded !== undefined && now - this.loaded.at < this.credentialsTtlMs)
      return this.loaded.app;
    const app = this.loadApp();
    const entry = { at: now, app };
    this.loaded = entry;
    // A failed load is not remembered: the next call tries again.
    app.catch(() => {
      if (this.loaded === entry) this.loaded = undefined;
    });
    return app;
  }

  private async loadApp(): Promise<App | undefined> {
    const credentials = await loadGitHubApp(this.secrets);
    if (credentials === undefined) return undefined;
    const id = `${String(credentials.appId)}:${createHash('sha256').update(credentials.privateKey).digest('hex')}`;
    if (this.current?.id === id) return this.current;
    this.installations.clear();
    this.current = {
      appId: credentials.appId,
      id,
      auth: createAppAuth({
        appId: credentials.appId,
        privateKey: credentials.privateKey,
        request: this.req,
      }),
    };
    return this.current;
  }

  private async installationToken(
    app: App,
    target: GitHubRepo,
    permissions: Record<string, string> = READ_ONLY,
    grant?: string,
  ): Promise<string> {
    const installationId = await this.installationId(app, target);
    const wanted: InstallationAuthOptions = {
      type: 'installation',
      installationId,
      repositoryNames: [target.repo],
      permissions,
    };
    try {
      let issued = await app.auth(wanted);
      if (Date.parse(issued.expiresAt) - this.now() < MIN_TOKEN_LIFE_MS)
        issued = await app.auth({ ...wanted, refresh: true });
      return issued.token;
    } catch (error) {
      // The installation was removed since it was looked up.
      if (statusOf(error) === 404) this.installations.delete(this.installationKey(app, target));
      throw this.failure(
        error,
        permissions === READ_ONLY ? 'token' : 'write-token',
        target,
        undefined,
        grant,
      );
    }
  }

  private async installationId(app: App, target: GitHubRepo): Promise<number> {
    const key = this.installationKey(app, target);
    const known = this.installations.get(key);
    if (known !== undefined && this.now() - known.at < this.installationTtlMs) return known.id;

    let jwt: string;
    try {
      jwt = (await app.auth({ type: 'app' })).token;
    } catch {
      throw new GitHubAppAuthFailedError('the private key could not be used to sign a request');
    }
    const response = await this.call(
      'installation',
      target,
      'GET /repos/{owner}/{repo}/installation',
      { owner: target.owner, repo: target.repo, headers: { authorization: `bearer ${jwt}` } },
    );
    const id = (response.data as { id?: unknown }).id;
    if (typeof id !== 'number')
      throw new GitHubApiUnavailableError('it answered with something unexpected');
    this.installations.set(key, { id, at: this.now() });
    return id;
  }

  private installationKey(app: App, target: GitHubRepo): string {
    return `${app.id}/${target.owner}/${target.repo}`;
  }

  /** One API call, with a time limit, and every failure turned into one of our own errors. */
  private async call(
    where: Where,
    target: GitHubRepo | undefined,
    route: string,
    parameters: Record<string, unknown>,
  ): Promise<{ data: unknown }> {
    try {
      return await this.req(route, {
        ...parameters,
        request: { signal: AbortSignal.timeout(this.timeoutMs) },
      });
    } catch (error) {
      throw this.failure(
        error,
        where,
        target,
        route.includes('{+branch}') ? parameters.branch : undefined,
      );
    }
  }

  /**
   * Maps what GitHub, the network or the signing library threw to an error that says what to do
   * and carries nothing from the request: its headers hold the token or a signed JWT.
   */
  private failure(
    error: unknown,
    where: Where,
    target: GitHubRepo | undefined,
    branch?: unknown,
    grant?: string,
  ): Error {
    const status = statusOf(error);
    if (status === undefined) return new GitHubApiUnavailableError('the request did not complete');
    // Calls about the App itself name no repo, so a 404 there is not "not installed".
    if (target === undefined) {
      if (status === 401)
        return new GitHubAppAuthFailedError(
          'the App id or private key is wrong, or the key was revoked',
        );
      if (status === 403 && !limited(error))
        return new GitHubAppAuthFailedError('the App is suspended or not allowed to do this');
      return new GitHubApiUnavailableError(
        status === 403 || status === 429
          ? 'it is limiting requests'
          : `it answered ${String(status)}`,
        status === 403 || status === 429 ? retryAtOf(error) : undefined,
      );
    }
    if (status === 404 && where === 'file')
      return new GitHubFileNotFoundError(target.owner, target.repo);
    if (status === 404 && where === 'permission')
      return new GitHubUserNotFoundError(target.owner, target.repo);
    if (status === 404)
      return where === 'ref'
        ? new GitHubBranchNotFoundError(target.owner, target.repo, String(branch))
        : new GitHubAppNotInstalledError(target.owner, target.repo);
    if (status === 401)
      return new GitHubAppAuthFailedError(
        'the App id or private key is wrong, or the key was revoked',
      );
    if (status === 422)
      return new GitHubAppAuthFailedError(
        where === 'write-token'
          ? `the App has not been granted ${grant ?? 'write access'} on this repository; an owner must accept the new permission`
          : 'the App does not have read access to Contents and Metadata for this repository',
      );
    if (status === 403 && !limited(error))
      return new GitHubAppAuthFailedError('the App is suspended or not allowed to do this');
    return new GitHubApiUnavailableError(
      status === 403 || status === 429
        ? 'it is limiting requests'
        : `it answered ${String(status)}`,
      status === 403 || status === 429 ? retryAtOf(error) : undefined,
    );
  }
}
