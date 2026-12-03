import type { Logger } from 'pino';
import type { BrainStore } from '../brain/store.js';
import type { GitHosts } from '../hosts/registry.js';
import { renderCheck } from './check.js';
import type { GateSettings } from './gate.js';
import type { ReviewRuns } from './runs.js';

export interface GateTimeoutOptions {
  runs: ReviewRuns;
  store: () => Promise<BrainStore>;
  hosts: GitHosts;
  /** The gate of a repo, as its reviews read it (override, repo file, platform). */
  gateOf: (repoId: string) => Promise<GateSettings>;
  logger: Logger;
  now?: () => Date;
}

export interface GateTimeoutReport {
  /** Checks ended because no verdict arrived in time. */
  ended: number;
  /** Runs looked at. */
  looked: number;
}

/** No gate waits less than this, so younger runs are not looked at (see `TIMEOUT_MINUTES`). */
const SHORTEST_WAIT_MS = 60_000;

/**
 * Ends the check of a blocking review that has waited too long for a verdict.
 * A required check that stays pending, or that was never reported because the run is still queued
 * or waiting for the brain, stops every merge of that PR, so during an outage of the hub, a worker
 * or a model the check is ended instead: neutral ("not reviewed") by default, failure if the repo's
 * gate says `closed`. The run is left as it is, so if it finishes later its own check replaces
 * this one. Only blocking repos are touched: an advisory check cannot hold a merge.
 *
 * A review that finishes in the moment between this looking and posting can have its result
 * replaced by the neutral one. That only turns a late answer into the fail-open one, and the next
 * push is reviewed afresh.
 */
export async function endTimedOutChecks(options: GateTimeoutOptions): Promise<GateTimeoutReport> {
  const { runs, hosts, logger } = options;
  const now = (options.now ?? (() => new Date()))();
  const candidates = await runs.openBefore(new Date(now.getTime() - SHORTEST_WAIT_MS));
  const report: GateTimeoutReport = { ended: 0, looked: candidates.length };
  const store = await options.store();

  for (const run of candidates) {
    const key = { repo: run.repo, pr: run.pr, headSha: run.headSha };
    try {
      const gate = await options.gateOf(run.repo);
      if (gate.mode !== 'blocking') continue;
      const waited = now.getTime() - (run.waitingSince ?? run.createdAt).getTime();
      if (waited < gate.timeoutMinutes * 60_000) continue;
      const repo = await store.getRepo(run.repo);
      const publisher = repo === undefined ? undefined : hosts.get(repo.host)?.publisher;
      if (repo === undefined || publisher === undefined) continue;

      // Claimed before posting, so two workers do not post it twice, and taken back if posting fails.
      if (!(await runs.markTimedOut(key, now))) continue;
      try {
        await publisher.setCheck(
          {
            repo: { repoId: repo.repoId, gitUrl: repo.gitUrl, trackedBranch: repo.trackedBranch },
            headSha: run.headSha,
          },
          renderCheck({
            phase: 'timed-out',
            minutes: gate.timeoutMinutes,
            closed: gate.onTimeout === 'closed',
          }),
        );
      } catch (error) {
        await runs.clearTimedOut(key);
        throw error;
      }
      report.ended += 1;
      logger.warn(
        { ...key, minutes: gate.timeoutMinutes, onTimeout: gate.onTimeout },
        'no verdict in time, the check was ended',
      );
    } catch (error) {
      // One run's trouble (the host is down, a setting cannot be read) must not stop the others.
      logger.warn({ err: error, ...key }, 'could not end the check of a run that waited too long');
    }
  }
  return report;
}
