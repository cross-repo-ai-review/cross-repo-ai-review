import type { Findings } from './findings-store.js';
import type { Logger } from 'pino';
import type { AuditLog } from '../audit/audit-log.js';
import type { BrainStore } from '../brain/store.js';
import type { GitHosts } from '../hosts/registry.js';
import type { RepoPermission } from '../hosts/types.js';
import type { OverrideJob } from './override-queue.js';
import type { GateSettings } from './gate.js';
import type { ReviewKey, ReviewRuns } from './runs.js';

export interface OverrideProcessorOptions {
  runs: Pick<ReviewRuns, 'get' | 'setOverride' | 'clearOverride'>;
  /** Where the outcome of the run's findings is kept (analytics). Without it nothing is recorded there. */
  findings?: Pick<Findings, 'setOverridden'>;
  store: () => Promise<BrainStore>;
  hosts: GitHosts;
  /** The gate of a repo as its reviews read it (override, repo file, platform). */
  gateOf: (repoId: string) => Promise<GateSettings>;
  audit: AuditLog;
  /** Runs a finished review again, so its check and comment catch up. Returns whether it did. */
  requeue: (key: ReviewKey) => Promise<boolean>;
  logger: Logger;
  now?: () => Date;
}

export type OverrideOutcome =
  | { kind: 'ignored'; reason: string }
  | { kind: 'allowed' | 'refused'; reason?: string }
  | { kind: 'removed' };

/** The levels that may use the override label. */
const MAY_OVERRIDE: readonly RepoPermission[] = ['admin', 'write'];

const accessWords = (permission: RepoPermission) =>
  permission === 'none' ? 'they have no access to the repo' : 'they have read access only';

/**
 * Applies an override label event: who added the label, whether they may, and what
 * the review does about it. It runs from the queue, so a host that cannot answer is tried again;
 * only the last try gives up, refuses the label and says why, so a blocked check never waits on a
 * lookup that will not come. Every attempt in a blocking repo leaves an audit entry, with what the
 * check would have been.
 */
export function createOverrideProcessor(options: OverrideProcessorOptions) {
  const { runs, hosts, audit, logger } = options;
  const now = options.now ?? (() => new Date());

  return async function process(
    job: OverrideJob,
    attempt: { made: number; max: number },
  ): Promise<OverrideOutcome> {
    const repo = await (await options.store()).getRepo(job.repo);
    if (repo === undefined) return { kind: 'ignored', reason: 'the repo is not registered' };
    const gate = await options.gateOf(job.repo);
    if (job.label.toLowerCase() !== gate.overrideLabel.toLowerCase())
      return { kind: 'ignored', reason: 'not the override label' };
    if (gate.mode !== 'blocking')
      return { kind: 'ignored', reason: 'the repo is not in blocking mode' };

    const key = { repo: job.repo, pr: job.pr, headSha: job.headSha };
    const run = await runs.get(key);
    const actor = `github:${job.login ?? 'unknown'}`;
    const target = { type: 'review', id: `${job.repo}#${String(job.pr)}` };
    const requestId = job.delivery ?? 'override';
    const wouldHaveBeen = run?.blockedBy ?? [];
    const catchUp = async () => {
      // A finished review that was blocked says so in its check and comment: run it again so they
      // say what the label did. One still running reads the label when it posts.
      if (run?.status === 'succeeded' && wouldHaveBeen.length > 0) await options.requeue(key);
    };

    if (job.action === 'unlabeled') {
      if (run?.override === undefined) return { kind: 'ignored', reason: 'no override to remove' };
      const auditId = await audit.start({
        actor,
        action: 'review.override-removed',
        target,
        requestId,
        details: { label: job.label, head: job.headSha.slice(0, 12), wasBy: run.override.by },
      });
      await runs.clearOverride(key);
      await options.findings?.setOverridden(key, false);
      await audit.finish(auditId, 'succeeded');
      await catchUp();
      return { kind: 'removed' };
    }

    if (run === undefined) {
      const auditId = await audit.start({
        actor,
        action: 'review.override',
        target,
        requestId,
        details: {
          label: job.label,
          head: job.headSha.slice(0, 12),
          outcome: 'no review of this head',
        },
      });
      await audit.finish(auditId, 'failed', 'OVERRIDE_NO_REVIEW');
      return { kind: 'ignored', reason: 'no review of this head' };
    }

    // Who may override: not decided here from what the delivery says about itself, but by asking the
    // host what this person may do in this repo.
    let permission: RepoPermission | undefined;
    let allowed = false;
    let reason: string | undefined;
    let errorCode = 'OVERRIDE_REFUSED';
    if (job.login === undefined) {
      reason = 'GitHub did not say who added the label';
    } else if (job.senderType === 'Bot' || job.login.endsWith('[bot]')) {
      reason = 'a bot cannot override';
    } else {
      const adapter = hosts.get(repo.host);
      if (adapter?.permissionOf === undefined) {
        reason = 'this git host cannot say who may override';
      } else {
        try {
          permission = await adapter.permissionOf(
            { repoId: repo.repoId, gitUrl: repo.gitUrl, trackedBranch: repo.trackedBranch },
            job.login,
          );
          allowed = MAY_OVERRIDE.includes(permission);
          if (!allowed) reason = accessWords(permission);
        } catch (error) {
          // Another try is coming: let the queue wait and ask again. On the last, refuse and say so.
          if (attempt.made + 1 < attempt.max) throw error;
          reason = 'their access to the repo could not be checked';
          errorCode = 'OVERRIDE_PERMISSION_UNCHECKED';
          logger.warn(
            { err: error, ...key },
            'could not check who may override, refusing the label',
          );
        }
      }
    }

    const auditId = await audit.start({
      actor,
      action: 'review.override',
      target,
      requestId,
      details: {
        label: job.label,
        head: job.headSha.slice(0, 12),
        allowed,
        ...(permission !== undefined && { permission }),
        ...(reason !== undefined && { reason }),
        wouldHaveBeen,
        status: run.status,
      },
    });
    await runs.setOverride(key, {
      by: job.login ?? 'unknown',
      at: now(),
      label: job.label,
      allowed,
      ...(permission !== undefined && { permission }),
      ...(reason !== undefined && { reason }),
    });
    // The label let a known break through: its findings are overridden, not left open.
    if (allowed && wouldHaveBeen.length > 0)
      await options.findings?.setOverridden(key, true, now());
    await audit.finish(auditId, allowed ? 'succeeded' : 'failed', allowed ? undefined : errorCode);
    await catchUp();
    return allowed
      ? { kind: 'allowed' }
      : { kind: 'refused', ...(reason !== undefined && { reason }) };
  };
}
