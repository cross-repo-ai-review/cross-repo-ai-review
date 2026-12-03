import type { Db } from 'mongodb';
import { COLLECTIONS } from '../db/collections.js';

/**
 * Brain versions are insert-only, so without this they only accumulate. Pruning keeps the newest
 * `keep` versions of each repo and anything still in use (architecture: Data and retention).
 */
export const MIN_KEPT_VERSIONS = 2;
export const DEFAULT_KEPT_VERSIONS = 20;
const DELETE_CHUNK = 200;

export interface PruneVersionsOptions {
  /** Newest versions to keep per repo, at least `MIN_KEPT_VERSIONS`. */
  keep: number;
  /** Count what would go and delete nothing. */
  dryRun?: boolean;
}

export interface PruneVersionsReport {
  dryRun: boolean;
  /** Repos that had versions to remove. */
  repos: number;
  versions: number;
  /** Stored batches that went with them. */
  entries: number;
}

/**
 * Removes the old brain versions of every repo. A version is never removed if it is among the
 * newest `keep` of its repo, is the current version, or is one the reverse index was built from
 * (the index state, or any bucket), or one a stored review run names. A reader of a version that
 * is protected can therefore never lose it. The header goes first, because it is the commit point: a reader then sees the
 * version as gone, never as half there, and its batches follow. Idempotent: a repeat finds
 * nothing, and a run that stops half way is finished by the next.
 *
 * Batches with no header (a writer that is still busy, or one that crashed) are left alone:
 * from the outside they look the same, and a writer's own cleanup removes a loser's batches.
 */
export async function pruneBrainVersions(
  db: Db,
  options: PruneVersionsOptions,
): Promise<PruneVersionsReport> {
  const keep = Math.max(MIN_KEPT_VERSIONS, Math.floor(options.keep));
  const dryRun = options.dryRun === true;
  const report: PruneVersionsReport = { dryRun, repos: 0, versions: 0, entries: 0 };
  const versions = db.collection(COLLECTIONS.brainVersions);
  const entries = db.collection(COLLECTIONS.brainEntries);
  const names = db.collection(COLLECTIONS.nameIndex);

  const crowded = await versions
    .aggregate<{ _id: string }>([
      { $group: { _id: '$repoId', n: { $sum: 1 } } },
      { $match: { n: { $gt: keep } } },
    ])
    .toArray();
  if (crowded.length === 0) return report;
  const inUse = await versionsInUse(db);

  for (const { _id: repoId } of crowded.sort((a, b) => (a._id < b._id ? -1 : 1))) {
    const all = await versions
      .find({ repoId }, { projection: { version: 1 } })
      .sort({ version: -1 })
      .toArray();
    const protectedHere = inUse.get(repoId) ?? new Set<number>();
    const old = all
      .slice(keep)
      .map((d) => d.version as number)
      .filter((v) => !protectedHere.has(v));
    if (old.length === 0) continue;
    report.repos += 1;
    report.versions += old.length;
    for (let i = 0; i < old.length; i += DELETE_CHUNK) {
      const chunk = old.slice(i, i + DELETE_CHUNK);
      if (dryRun) {
        report.entries += await entries.countDocuments({ repoId, version: { $in: chunk } });
        continue;
      }
      await versions.deleteMany({ repoId, version: { $in: chunk } });
      await names.deleteMany({ repoId, version: { $in: chunk } });
      report.entries += (
        await entries.deleteMany({ repoId, version: { $in: chunk } })
      ).deletedCount;
    }
  }
  return report;
}

/** Per repo, the versions something still reads: the current one, the index's inputs and review pins. */
async function versionsInUse(db: Db): Promise<Map<string, Set<number>>> {
  const used = new Map<string, Set<number>>();
  const add = (repoId: string, version: unknown) => {
    if (typeof version !== 'number' || version < 1) return;
    used.set(repoId, (used.get(repoId) ?? new Set<number>()).add(version));
  };

  for (const brain of await db
    .collection(COLLECTIONS.brains)
    .find({}, { projection: { repoId: 1, currentVersion: 1 } })
    .toArray())
    add(brain.repoId as string, brain.currentVersion);

  // The state and every bucket name the versions they were built from; a bucket is only rewritten
  // when its own inputs change, so it can name an older version than the state does.
  for (const state of await db
    .collection(COLLECTIONS.indexState)
    .find({}, { projection: { builtFromVersions: 1 } })
    .toArray())
    for (const [repoId, version] of Object.entries(
      (state.builtFromVersions ?? {}) as Record<string, unknown>,
    ))
      add(repoId, version);

  const named = await db
    .collection(COLLECTIONS.reverseIndex)
    .aggregate<{ _id: { repo: string; version: number } }>([
      { $project: { kv: { $objectToArray: '$builtFromVersions' } } },
      { $unwind: '$kv' },
      { $group: { _id: { repo: '$kv.k', version: '$kv.v' } } },
    ])
    .toArray();
  for (const { _id } of named) add(_id.repo, _id.version);

  // A stored review names the version of every brain it read; its evidence points into those, so
  // they stay for as long as the run does. A finding names its run by key (`repo`, `pr`, `headSha`) and is never pruned,
  // so it is covered through the run; retention for runs, if added, must keep that rule.
  const reviewed = await db
    .collection(COLLECTIONS.reviewRuns)
    .aggregate<{ _id: { repo: string; version: number } }>([
      { $unwind: '$brainVersions' },
      { $group: { _id: { repo: '$brainVersions.repoId', version: '$brainVersions.version' } } },
    ])
    .toArray();
  for (const { _id } of reviewed) add(_id.repo, _id.version);
  return used;
}
