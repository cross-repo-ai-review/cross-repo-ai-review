import { HOST_ID_PATTERN, type RepoDoc } from '../brain/documents.js';
import { RepoNotRegisteredError } from '../brain/errors.js';
import type { BrainStore, RepoPatch } from '../brain/store.js';
import { checkPromptUrl, checkRepoUrl, type UrlPolicy } from '../git/policy.js';
import type { GitHosts } from '../hosts/registry.js';
import { parseRef } from '../git/url.js';
import { NotFoundError, ValidationError } from '../lib/errors.js';
import { repoIdSchema } from '../lib/repo-id.js';

/** The git-host adapters the hub has. More are added with their adapter (architecture: Git layer). */
export const DEFAULT_KNOWN_HOSTS: readonly string[] = ['github'];
const DEFAULT_HOST = 'github';

export interface RegisterRepoInput {
  repoId: string;
  gitUrl: string;
  trackedBranch: string;
  /** The git-host adapter; defaults to `github`. */
  host?: string;
  /** Where the repo's review prompt is; omit when it has none. */
  reviewPromptUrl?: string;
}

export interface RegistryService {
  /** Registers a repo, or updates its URL, branch and host; the stored review prompt is kept unless one is given. */
  register(input: RegisterRepoInput): Promise<RepoDoc>;
  /** Registers a repo that must not exist yet (`REPO_EXISTS` otherwise), after the same checks as `register`. */
  create(input: RegisterRepoInput): Promise<RepoDoc>;
  /**
   * Changes some fields of a registered repo after the same checks (`REPO_NOT_FOUND` if it is not
   * registered). The host cannot change. `reviewPromptUrl: null` removes the prompt.
   */
  update(repoId: string, patch: RepoPatch): Promise<RepoDoc>;
  /** Sets the repo's review prompt URL, or removes it with `null` ("this repo has no review prompt"). */
  setReviewPrompt(repoId: string, url: string | null): Promise<RepoDoc>;
}

export interface RegistryOptions {
  policy: UrlPolicy;
  /** The adapters; a repo's URL is also checked by the adapter of its host, and the adapters' ids are the hosts allowed. */
  hosts?: GitHosts;
  /** Overrides the host ids allowed (tests); otherwise those of `hosts`. */
  knownHosts?: readonly string[];
}

/**
 * What an admin may register (architecture: Setup, Cloning, Review prompt). Everything an admin
 * types is checked here, before it is stored, so the workers can trust what the registry holds:
 * a repo id that is safe in contract ids, a git URL on an allowed host, a branch git cannot read as
 * an option, and a review prompt URL that does not point inside the network.
 */
export function createRegistryService(
  getStore: () => Promise<BrainStore>,
  { policy, hosts, knownHosts = hosts?.ids() ?? DEFAULT_KNOWN_HOSTS }: RegistryOptions,
): RegistryService {
  /** Everything an admin typed, checked before it is stored; returns the normalised values. */
  function check(input: RegisterRepoInput): {
    host: string;
    gitUrl: string;
    reviewPromptUrl: string | undefined;
  } {
    const host = input.host ?? DEFAULT_HOST;
    const issues: string[] = [];
    const idResult = repoIdSchema.safeParse(input.repoId);
    if (!idResult.success)
      issues.push(`repoId: ${idResult.error.issues[0]?.message ?? 'is invalid'}`);
    if (!HOST_ID_PATTERN.test(host) || !knownHosts.includes(host))
      issues.push(`host: must be one of ${knownHosts.join(', ')}`);
    if (issues.length > 0) throw new ValidationError(issues);

    // These throw their own typed errors (GIT_URL_REJECTED, PROMPT_URL_REJECTED).
    const { url } = checkRepoUrl(input.gitUrl, policy);
    // The host's own rules: a GitHub repo must be https://github.com/<owner>/<repo>.
    hosts?.get(host)?.assertRepoUrl(url);
    parseRef(input.trackedBranch);
    return {
      host,
      gitUrl: url,
      reviewPromptUrl:
        input.reviewPromptUrl === undefined
          ? undefined
          : checkPromptUrl(input.reviewPromptUrl, policy).href,
    };
  }

  return {
    async register(input) {
      const checked = check(input);
      return (await getStore()).registerRepo({
        repoId: input.repoId,
        host: checked.host,
        gitUrl: checked.gitUrl,
        trackedBranch: input.trackedBranch,
        ...(checked.reviewPromptUrl === undefined
          ? {}
          : { reviewPromptUrl: checked.reviewPromptUrl }),
      });
    },

    async create(input) {
      const checked = check(input);
      return (await getStore()).createRepo({
        repoId: input.repoId,
        host: checked.host,
        gitUrl: checked.gitUrl,
        trackedBranch: input.trackedBranch,
        ...(checked.reviewPromptUrl === undefined
          ? {}
          : { reviewPromptUrl: checked.reviewPromptUrl }),
      });
    },

    async update(repoId, patch) {
      if (Object.values(patch).every((value) => value === undefined))
        throw new ValidationError(['give at least one field to change']);
      const store = await getStore();
      const existing = await store.getRepo(repoId);
      if (existing === undefined) throw new RepoNotRegisteredError(repoId);
      const checked: RepoPatch = {};
      if (patch.gitUrl !== undefined) {
        const { url } = checkRepoUrl(patch.gitUrl, policy);
        hosts?.get(existing.host)?.assertRepoUrl(url);
        checked.gitUrl = url;
      }
      if (patch.trackedBranch !== undefined) {
        parseRef(patch.trackedBranch);
        checked.trackedBranch = patch.trackedBranch;
      }
      if (patch.enabled !== undefined) checked.enabled = patch.enabled;
      if (patch.localOnly !== undefined) checked.localOnly = patch.localOnly;
      if (patch.reviewPromptUrl !== undefined)
        checked.reviewPromptUrl =
          patch.reviewPromptUrl === null
            ? null
            : checkPromptUrl(patch.reviewPromptUrl, policy).href;
      const updated = await store.updateRepo(repoId, checked);
      if (updated === undefined) throw new RepoNotRegisteredError(repoId);
      return updated;
    },

    async setReviewPrompt(repoId, url) {
      const prompt = url === null ? undefined : checkPromptUrl(url, policy).href;
      const repo = await (await getStore()).setReviewPromptUrl(repoId, prompt);
      if (repo === undefined) throw new NotFoundError(`No repo ${repoId} is registered`);
      return repo;
    },
  };
}
