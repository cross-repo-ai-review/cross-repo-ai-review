import { scanDirectory, type ScannedDirectory } from './scan-directory.js';
import { cloneRepo, type Checkout, type CloneOptions } from '../git/clone.js';
import type { UrlPolicy } from '../git/policy.js';
import type { GitHosts } from '../hosts/registry.js';
import type { BrainStore } from '../brain/store.js';
import type { IndexUpdateResult } from '../brain/index-updater.js';
import { BrainLockLostError } from '../brain/errors.js';
import type { ScanKey } from '../jobs/scan-jobs.js';
import {
  ScanAbortedError,
  ScanRepoDisabledError,
  ScanHostUnsupportedError,
  ScanRepoNotFoundError,
  ScanShaMismatchError,
} from './scan-errors.js';

export { scanDirectory, type ScannedDirectory } from './scan-directory.js';

/** Scans a checked-out repo. `signal` stops the scan when it aborts. */
export type ScanTree = (
  repoId: string,
  dir: string,
  signal?: AbortSignal,
) => Promise<ScannedDirectory>;

export interface ScanOutcome {
  /** The brain version the commit is stored as. */
  version: number;
  /** False when the brain already held exactly this scan. */
  created: boolean;
  counts: { exposes: number; consumes: number; problems: number };
  /** What the reverse-index update after the scan did (or `ran: false` if another updater was on it). */
  index: IndexUpdateResult;
}

export interface ScanService {
  /** Scans one commit of a registered repo and stores it. Safe to run again for the same key. */
  scan(key: ScanKey, signal?: AbortSignal): Promise<ScanOutcome>;
}

export interface ScanServiceOptions {
  policy: UrlPolicy;
  /** The git host adapters; each repo is read through the one named by its `host`. */
  hosts: GitHosts;
  /** Fetches the commit; tests replace it. */
  clone?: (options: CloneOptions) => Promise<Checkout>;
  /**
   * Scans the checked-out directory. The default runs in this process; the scan worker passes
   * `isolatedScanTree` so a parser that hangs or exhausts memory cannot take the worker with it.
   * Tests replace it to act while a scan is running.
   */
  scanTree?: ScanTree;
  /**
   * When the scan of a commit was first asked for (its `scan_jobs` record), which orders commits by
   * push: a late scan of an older commit never takes the brain back. Absent, every scan is made current.
   */
  requestedAt?: (key: ScanKey) => Promise<Date | undefined>;
}

/**
 * What a scan job does (architecture: Brain lock and versioning, Cloning). The whole scan runs
 * under the repo's brain lock, so a second scan of the same repo waits its turn instead of
 * racing, and the brain shows `updating` with the commit being scanned. Nothing is stored if the
 * job is stopped or the lock is lost on the way; storing the same scan again is a no-op, so a
 * retry after any failure is safe.
 */
export function createScanService(
  getStore: () => Promise<BrainStore>,
  { policy, hosts, clone = cloneRepo, scanTree = scanDirectory, requestedAt }: ScanServiceOptions,
): ScanService {
  return {
    async scan(key, signal) {
      const store = await getStore();
      const repo = await store.getRepo(key.repoId);
      if (repo === undefined) throw new ScanRepoNotFoundError(key.repoId);
      if (!repo.enabled) throw new ScanRepoDisabledError(key.repoId);

      // Before the brain lock, so a host that refuses us (an App that is not installed, GitHub
      // down) leaves the brain exactly as it was. The access is short-lived and used at once.
      const adapter = hosts.get(repo.host);
      if (adapter === undefined) throw new ScanHostUnsupportedError(repo.host);
      const access = await adapter.cloneAccess({
        repoId: repo.repoId,
        gitUrl: repo.gitUrl,
        trackedBranch: repo.trackedBranch,
      });

      const stored = await store.updateBrain(key.repoId, { targetSha: key.sha }, async (writer) => {
        const stopped = () => {
          if (signal?.aborted === true) return new ScanAbortedError();
          if (writer.signal.aborted)
            return BrainLockLostError.from(writer.signal.reason, key.repoId);
          return undefined;
        };
        const checkout = await clone({
          url: access.url,
          ref: key.sha,
          policy,
          ...(access.credentials !== undefined && { credentials: access.credentials }),
        });
        try {
          if (checkout.sha !== key.sha) throw new ScanShaMismatchError(key.sha, checkout.sha);
          const beforeScan = stopped();
          if (beforeScan) throw beforeScan;
          const { profile, result } = await scanTree(
            key.repoId,
            checkout.dir,
            AbortSignal.any([...(signal ? [signal] : []), writer.signal]),
          );
          // Checked again: scanning is the long step, and a late result must not be stored.
          const afterScan = stopped();
          if (afterScan) throw afterScan;
          const asked = await requestedAt?.(key);
          const saved = await writer.saveVersion({
            repoId: key.repoId,
            commitSha: checkout.sha,
            stack: profile,
            result,
            ...(asked !== undefined && { requestedAt: asked }),
          });
          return {
            ...saved,
            counts: {
              exposes: result.exposes.length,
              consumes: result.consumes.length,
              problems: result.problems.length,
            },
          };
        } finally {
          await checkout.dispose();
        }
      });

      // After the lock is released, so the version is current when the index reads it. If this
      // fails the job is retried, and the retry finds the version already stored.
      const index = await store.requestIndexUpdate();
      return { version: stored.version, created: stored.created, counts: stored.counts, index };
    },
  };
}
