import type { Db } from 'mongodb';
import { COLLECTIONS } from '../db/collections.js';
import { secretNameOf as noticeSecretOf } from '../notices/channels.js';

/**
 * Wipes everything stored for one repo: the batches and headers of every brain version, the
 * brain's control record, its scan records, its review runs and findings, its review settings, its notice channel, and last the repo
 * itself, so a purge that stops half way leaves a deleted repo that can be purged again. The
 * audit log is never touched. The reverse index is not either: a deleted repo is already left out
 * of it, and the next update would drop anything of the repo's that is left.
 */
export async function purgeRepoData(db: Db, repoId: string): Promise<void> {
  await db.collection(COLLECTIONS.brainEntries).deleteMany({ repoId });
  await db.collection(COLLECTIONS.nameIndex).deleteMany({ repoId });
  await db.collection(COLLECTIONS.brainVersions).deleteMany({ repoId });
  await db.collection(COLLECTIONS.brains).deleteMany({ repoId });
  await db.collection(COLLECTIONS.scanJobs).deleteMany({ repoId });
  await db.collection(COLLECTIONS.findings).deleteMany({ repo: repoId });
  await db.collection(COLLECTIONS.reviewRuns).deleteMany({ repo: repoId });
  await db.collection(COLLECTIONS.repoConfigs).deleteOne({ _id: repoId as never });
  // Its notice channel, and the encrypted webhook address that goes with it.
  await db.collection(COLLECTIONS.noticeChannels).deleteOne({ _id: repoId as never });
  await db.collection(COLLECTIONS.secrets).deleteOne({ name: noticeSecretOf(repoId) });
  await db.collection(COLLECTIONS.repos).deleteOne({ repoId });
}

export interface PurgeReport {
  /** The repos whose time was up and that were wiped, or would be with `dryRun`. */
  purged: string[];
  /** Time was up, but a scan is running: tried again the next night. */
  busy: string[];
}

/** Wipes the repos deleted before `before`, except those a scan is running for. */
export async function purgeExpiredRepos(
  db: Db,
  before: Date,
  options: { dryRun?: boolean } = {},
): Promise<PurgeReport> {
  const ids: unknown[] = await db
    .collection(COLLECTIONS.repos)
    .distinct('repoId', { deletedAt: { $lt: before } });
  const report: PurgeReport = { purged: [], busy: [] };
  for (const id of ids) {
    if (typeof id !== 'string') continue;
    const running = await db
      .collection(COLLECTIONS.scanJobs)
      .countDocuments({ repoId: id, status: 'running' });
    if (running > 0) {
      report.busy.push(id);
      continue;
    }
    if (options.dryRun !== true) await purgeRepoData(db, id);
    report.purged.push(id);
  }
  return report;
}
