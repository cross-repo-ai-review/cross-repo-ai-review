import type { Logger } from 'pino';
import type { RepoDoc } from '../brain/documents.js';
import type { BrainStore } from '../brain/store.js';
import type { GitHosts } from '../hosts/registry.js';
import type { PollQueue } from './poller.js';
import type { RollupReport } from '../analytics/rollup.js';
import type { RetentionReport } from './retention.js';
import { trackedRepos } from './repos.js';

const DAY_MS = 86_400_000;

export interface ReconcileOptions {
  store: () => Promise<BrainStore>;
  hosts: GitHosts;
  queue: PollQueue;
  logger: Logger;
  /** Each night rescans 1/N of the repos, so every repo is rescanned every N days. */
  cycleDays: number;
  /** Clean-up of old versions and scan records, run after the index repair; see `applyRetention`. */
  retain?: () => Promise<RetentionReport>;
  /** Rolls findings into `analytics_daily`, after the clean-up; see `rollUp`. */
  rollUp?: () => Promise<RollupReport>;
  now?: () => Date;
}

export interface ReconcileReport {
  /** The reverse index was recomputed from the current versions (false when an update was running). */
  indexRepaired: boolean;
  /** Entries the repair had to write: anything above 0 means the index had drifted. */
  indexChanged: number;
  rescanned: string[];
  failed: { repoId: string; code: string }[];
  /** What the clean-up removed; absent when it is off or failed (it is logged, and never stops the rescans). */
  retention?: RetentionReport;
  /** What the analytics rollup recomputed; absent when it is off or failed (logged, and never stops the rescans). */
  analytics?: RollupReport;
}

/** The repos whose turn it is on this day: a fixed rotation, so no state is kept. */
export function reposForDay<T extends Pick<RepoDoc, 'repoId'>>(
  repos: readonly T[],
  day: number,
  cycleDays: number,
): T[] {
  return [...repos]
    .sort((a, b) => (a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0))
    .filter((_, index) => index % cycleDays === day % cycleDays);
}

/**
 * The nightly sweep (architecture: Change detection): recompute the reverse index from the
 * current versions, which repairs any drift, then rescan a rotating share of the repos in full,
 * which catches what a missed push, an extractor upgrade or a changed rule would leave stale.
 * A rescan of a commit already scanned stores nothing new unless the result differs.
 */
export async function reconcile(options: ReconcileOptions): Promise<ReconcileReport> {
  const { hosts, queue, logger } = options;
  const store = await options.store();
  const day = Math.floor((options.now ?? (() => new Date()))().getTime() / DAY_MS);
  const report: ReconcileReport = {
    indexRepaired: false,
    indexChanged: 0,
    rescanned: [],
    failed: [],
  };

  // Another updater running means it will see everything that changed; nothing to repair then.
  const repair = await store.requestIndexUpdate({ force: true });
  report.indexRepaired = repair.ran;
  report.indexChanged = repair.written.upserted + repair.written.deleted;

  if (options.retain !== undefined) {
    try {
      report.retention = await options.retain();
    } catch (error) {
      logger.error({ err: error }, 'retention failed; the nightly rescans go on');
    }
  }

  if (options.rollUp !== undefined) {
    try {
      report.analytics = await options.rollUp();
    } catch (error) {
      logger.error({ err: error }, 'the analytics rollup failed; the nightly rescans go on');
    }
  }

  for (const repo of reposForDay(await trackedRepos(store, hosts), day, options.cycleDays)) {
    const adapter = hosts.get(repo.host);
    if (adapter === undefined) continue;
    try {
      const sha = await adapter.headOf(repo);
      await queue.enqueue({ repoId: repo.repoId, sha, type: 'full' }, { force: true });
      report.rescanned.push(repo.repoId);
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : 'UNKNOWN';
      report.failed.push({ repoId: repo.repoId, code });
      logger.warn({ repoId: repo.repoId, code }, 'could not queue the nightly rescan');
    }
  }
  logger.info(
    { ...report, rescanned: report.rescanned.length, failed: report.failed.length },
    'reconciliation finished',
  );
  return report;
}
