import type { Logger } from 'pino';
import type { BrainStore } from '../brain/store.js';
import { parseRepoConfig, REPO_CONFIG_FILE } from '../config/repo-file.js';
import type { GitHosts } from '../hosts/registry.js';
import { fileValuesOf } from './resolve.js';
import type { RepoConfigStore, RepoFileState } from './store.js';

export interface RefreshOptions {
  store: () => Promise<BrainStore>;
  configs: RepoConfigStore;
  hosts: GitHosts;
  logger: Logger;
}

/**
 * Reads the repo's `.cross-repo-ai-review.yml` at the head of its **tracked branch** (never a pull
 * request's head, so a PR cannot change the rules it is judged by) and keeps what it found, with
 * its errors. Never throws: a host that cannot be reached leaves what was kept as it was, and a
 * scan must not fail because of it. Returns the state it kept, or `undefined` when nothing was read.
 */
export async function refreshRepoFile(
  options: RefreshOptions,
  repoId: string,
): Promise<RepoFileState | undefined> {
  const { configs, hosts, logger } = options;
  try {
    const repo = await (await options.store()).getRepo(repoId);
    if (repo === undefined) return undefined;
    const adapter = hosts.get(repo.host);
    if (adapter?.readFile === undefined) return undefined;
    const ref = { repoId: repo.repoId, gitUrl: repo.gitUrl, trackedBranch: repo.trackedBranch };
    const commitSha = await adapter.headOf(ref);
    const text = await adapter.readFile(ref, REPO_CONFIG_FILE, commitSha);
    const readAt = new Date();
    const state = ((): RepoFileState => {
      if (text === undefined)
        return { state: 'absent', commitSha, readAt, errors: [], warnings: [], values: {} };
      const parsed = parseRepoConfig(text);
      return parsed.ok
        ? {
            state: 'valid',
            commitSha,
            hash: parsed.hash,
            readAt,
            errors: [],
            warnings: parsed.warnings.slice(0, 50),
            values: fileValuesOf(parsed.config),
          }
        : {
            state: 'invalid',
            commitSha,
            hash: parsed.hash,
            readAt,
            errors: parsed.errors.slice(0, 50),
            warnings: [],
            values: {},
          };
    })();
    await configs.setFile(repoId, state);
    return state;
  } catch (err) {
    logger.warn({ err, repoId }, 'the repo file could not be read, keeping what was read before');
    return undefined;
  }
}
