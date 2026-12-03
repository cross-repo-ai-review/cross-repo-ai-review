import { diffContracts } from '../brain/diff.js';
import { addedNames } from './missing-uses.js';
import { linkAgainst } from '../brain/linker.js';
import type { BrainStore } from '../brain/store.js';
import type { Logger } from 'pino';
import type { PeerRun, PrRef } from './conflicts.js';
import type { ReviewKey, ReviewRuns } from './runs.js';
import type { ReviewQueue } from './queue.js';

/** The most reviews one change on a tracked branch sends back: a burst cannot flood the queue. */
export const MAX_RERUNS_PER_SCAN = 50;

/** Puts a finished review back on the queue; false when it cannot be run again (see `ReviewRuns.requeue`). */
export type Requeue = (key: ReviewKey, options?: { baselineSkipped?: boolean }) => Promise<boolean>;

export function requeuer(
  runs: Pick<ReviewRuns, 'requeue'>,
  queue: Pick<ReviewQueue, 'enqueue'>,
): Requeue {
  return async (key, options) => {
    const again = await runs.requeue(key, undefined, options);
    if (again === undefined) return false;
    await queue.enqueue(key, again.reruns ?? 1);
    return true;
  };
}

/** What a new version of a tracked branch did to the contracts around it. */
export interface BranchChange {
  repoId: string;
  /** Contracts of this repo that were removed, changed or added by the new commits. */
  changed: ReadonlySet<string>;
  /** Contracts (of any repo) that this repo's new version started using. */
  newlyUsed: ReadonlySet<string>;
  /** The names the new commits made available: contracts added, and exports added to one that stays. */
  added: ReadonlySet<string>;
}

/**
 * The open PRs a change on a tracked branch makes out of date (architecture: PR review flow,
 * Several PRs at once, the base moves): a PR in that repo that changes a contract the new commits
 * changed; a PR whose contract gained a consumer; a PR that starts using a contract the new commits
 * changed (its use may now be missing); and a PR whose new use was missing and that the new commits
 * now provide. Each is run again once.
 */
export function stalePrs(change: BranchChange, open: readonly PeerRun[]): PrRef[] {
  return open
    .filter(
      (pr) =>
        (pr.repo === change.repoId &&
          pr.delta.changed.some((c) => change.changed.has(c.contractId))) ||
        pr.delta.changed.some((c) => change.newlyUsed.has(c.contractId)) ||
        pr.delta.addedUses.some(
          (u) =>
            u.providerRepo === change.repoId &&
            ((u.target !== undefined && change.changed.has(u.target)) ||
              (u.link === 'missing' && change.added.has(u.name))),
        ),
    )
    .map((pr) => ({ repo: pr.repo, pr: pr.pr, headSha: pr.headSha }));
}

/**
 * What the new version of a repo's tracked branch changed, against the version before it:
 * the contracts it exposes that moved, and the contracts it newly uses (linked the way the brain
 * links them, against the providers as they are now). Nothing when the two scans cannot be
 * compared (other extractor versions): a diff would blame the upgrade.
 */
export async function branchChange(
  store: BrainStore,
  repoId: string,
  version: number,
): Promise<BranchChange | undefined> {
  if (version < 2) return undefined;
  const [before, after] = await Promise.all([
    store.getVersion(repoId, version - 1),
    store.getVersion(repoId, version),
  ]);
  if (before === undefined || after === undefined) return undefined;
  const diff = diffContracts(before, after);
  if (!diff.comparable) return undefined;

  const known = new Set(before.consumes.map(refKey));
  const fresh = new Set(after.consumes.map(refKey).filter((key) => !known.has(key)));
  const newlyUsed = new Set<string>();
  if (fresh.size > 0) {
    const providers = (await store.currentSections(['exposes'])).map(({ header, content }) => ({
      repoId: header.repoId,
      exposes: content.exposes,
      identity: header.identity,
    }));
    for (const c of linkAgainst(
      { repoId, exposes: after.exposes, consumes: after.consumes },
      providers,
    ))
      if (fresh.has(refKey(c)) && c.target !== undefined) newlyUsed.add(c.target);
  }
  return {
    repoId,
    changed: new Set(diff.changes.map((c) => c.contractId)),
    newlyUsed,
    added: addedNames(
      diff.changes.map((c) => ({ name: c.name, change: c.change, parts: c.changes })),
    ),
  };
}

const refKey = (c: { kind: string; reference: { specifier: string; name: string } }) =>
  `${c.kind}\u0000${c.reference.specifier}\u0000${c.reference.name}`;

/**
 * Runs after a scan of a tracked branch stored a new version: sends back the open PRs it makes
 * out of date. A failure is the caller's to log; the scan has succeeded whatever happens here.
 */
export async function rerunAfterScan(input: {
  store: BrainStore;
  runs: Pick<ReviewRuns, 'openRuns' | 'skippedForBaseline'>;
  requeue: Requeue;
  repoId: string;
  version: number;
  log: Pick<Logger, 'info'>;
}): Promise<number> {
  // A review skipped because the baseline was scanned by other tool versions is tried again now that
  // the repo has a new version: it is the baseline that was missing, and a rescan is what mends it.
  // Whether the two are comparable now is the review's own check, so a run that still cannot be
  // compared is skipped again, once per scan.
  let retried = 0;
  for (const key of (await input.runs.skippedForBaseline(input.repoId)).slice(
    0,
    MAX_RERUNS_PER_SCAN,
  ))
    if (await input.requeue(key, { baselineSkipped: true })) retried += 1;
  if (retried > 0)
    input.log.info(
      { repoId: input.repoId, version: input.version, retried },
      'reviews skipped for a baseline that could not be compared were sent back after a rescan',
    );
  const change = await branchChange(input.store, input.repoId, input.version);
  if (
    change === undefined ||
    (change.changed.size === 0 && change.newlyUsed.size === 0 && change.added.size === 0)
  )
    return retried;
  const stale = stalePrs(change, await input.runs.openRuns()).slice(0, MAX_RERUNS_PER_SCAN);
  let again = 0;
  for (const pr of stale)
    if (await input.requeue({ repo: pr.repo, pr: pr.pr, headSha: pr.headSha })) again += 1;
  if (again > 0)
    input.log.info(
      { repoId: input.repoId, version: input.version, again },
      'open PRs made out of date by a new version of a tracked branch were sent back',
    );
  return retried + again;
}
