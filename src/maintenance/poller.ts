import type { Logger } from 'pino';
import type { RepoDoc } from '../brain/documents.js';
import type { BrainStore } from '../brain/store.js';
import type { GitHosts } from '../hosts/registry.js';
import type { EnqueueResult } from '../jobs/scan-queue.js';
import type { ScanKey } from '../jobs/scan-jobs.js';
import { trackedRepos } from './repos.js';

export interface PollQueue {
  enqueue(key: ScanKey, options?: { force?: boolean }): Promise<EnqueueResult>;
}

export interface PollOptions {
  store: () => Promise<BrainStore>;
  hosts: GitHosts;
  queue: PollQueue;
  logger: Logger;
  /** Branch lookups at the same time. */
  concurrency: number;
}

export interface PollReport {
  checked: number;
  /** The brain is already at the head of the branch. */
  upToDate: number;
  /** A scan was queued (or the queue was repaired for one already recorded as queued). */
  queued: number;
  /** A scan of the head is already queued or running. */
  inFlight: number;
  /** The scan of the head is `dead`: it is not retried here, an admin decides. */
  dead: number;
  /** The head had been scanned but an older commit is the current version, so it was scanned again. */
  corrected: number;
  failed: { repoId: string; code: string }[];
}

/**
 * Compares the head of every tracked branch with the commit the brain was built from and queues
 * a scan where they differ (architecture: Change detection). It covers a webhook that never
 * arrived, a repo whose webhooks cannot be installed, and a repo not scanned yet. It asks for
 * the same scan a webhook would (`incremental`, keyed by repo and commit), so the two never
 * double up. One repo failing never stops the others.
 */
export async function pollOnce(options: PollOptions): Promise<PollReport> {
  const { hosts, queue, logger } = options;
  const store = await options.store();
  const report: PollReport = {
    checked: 0,
    upToDate: 0,
    queued: 0,
    inFlight: 0,
    dead: 0,
    corrected: 0,
    failed: [],
  };

  const repos = await trackedRepos(store, hosts);

  const check = async (repo: RepoDoc): Promise<void> => {
    const adapter = hosts.get(repo.host);
    if (adapter === undefined) return;
    report.checked += 1;
    try {
      // The head first, then the brain: a scan that finishes in between makes them equal, not different.
      const head = await adapter.headOf(repo);
      const current = (await store.currentVersion(repo.repoId))?.commitSha;
      if (current === head) {
        report.upToDate += 1;
        return;
      }
      const key: ScanKey = { repoId: repo.repoId, sha: head, type: 'incremental' };
      const { job, accepted } = await queue.enqueue(key);
      if (accepted) {
        report.queued += 1;
      } else if (job.status === 'dead') {
        report.dead += 1;
        logger.warn(
          { repoId: repo.repoId, sha: head, error: job.error },
          'scan of branch head is dead',
        );
      } else if (job.status === 'succeeded') {
        // Scanned, yet another commit is current: an older retried scan finished last. Scan the
        // head again, but only if the branch has not moved on meanwhile, so a newer push whose
        // webhook is still in flight is never replaced by this older head.
        if ((await adapter.headOf(repo)) !== head) return;
        await queue.enqueue(key, { force: true });
        report.corrected += 1;
      } else {
        report.inFlight += 1;
      }
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : 'UNKNOWN';
      report.failed.push({ repoId: repo.repoId, code });
      logger.warn({ repoId: repo.repoId, code }, 'could not check the branch head');
    }
  };

  const pending = [...repos];
  const lanes = Array.from({ length: Math.min(options.concurrency, pending.length) }, async () => {
    for (let repo = pending.shift(); repo !== undefined; repo = pending.shift()) await check(repo);
  });
  await Promise.all(lanes);
  logger.info({ ...report, failed: report.failed.length }, 'poll finished');
  return report;
}
