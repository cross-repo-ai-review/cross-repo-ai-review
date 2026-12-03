import type { BrainStore } from '../brain/store.js';
import type { GitHosts } from '../hosts/registry.js';
import type { Logger } from 'pino';
import { renderCheck } from './check.js';
import type { ReviewRunDoc } from './runs.js';

export interface WaitingCheckOptions {
  store: BrainStore;
  hosts: GitHosts;
  logger: Logger;
}

/**
 * Posts the *waiting* check for a run that holds until its repo's brain has caught up with the PR
 * base (architecture: PR review flow, step 3), so the PR page says why nothing has happened yet.
 * The check is a courtesy: any failure is logged and never stops the review, and the running
 * check replaces this one when the review starts.
 */
export function createWaitingCheck(options: WaitingCheckOptions) {
  const { store, hosts, logger } = options;
  return async (run: ReviewRunDoc): Promise<void> => {
    try {
      const repo = await store.getRepo(run.repo);
      const publisher = repo === undefined ? undefined : hosts.get(repo.host)?.publisher;
      if (repo === undefined || publisher === undefined) return;
      await publisher.setCheck(
        {
          repo: { repoId: repo.repoId, gitUrl: repo.gitUrl, trackedBranch: repo.trackedBranch },
          headSha: run.headSha,
        },
        renderCheck({ phase: 'waiting' }),
      );
    } catch (error) {
      logger.warn({ err: error, repo: run.repo, pr: run.pr }, 'the waiting check was not posted');
    }
  };
}
