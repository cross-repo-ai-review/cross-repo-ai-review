import type { Db } from 'mongodb';
import type { Logger } from 'pino';
import { purgeExpiredRepos, type PurgeReport } from '../brain/purge.js';
import { pruneBrainVersions, type PruneVersionsReport } from '../brain/retention.js';
import type { ScanJobs } from '../jobs/scan-jobs.js';

const DAY_MS = 86_400_000;

/** What the installation keeps (architecture: Data and retention). The audit log is never pruned. */
export interface RetentionPolicy {
  /** Newest brain versions kept per repo. */
  brainVersions: number;
  /** Days a succeeded scan record is kept. */
  scanJobsDays: number;
  /** Days a dead scan record is kept, longer than the rest because someone has to see it. */
  deadScanJobsDays: number;
  /** Days a deleted repo can be restored before it is wiped. */
  deletedRepoDays: number;
}

export interface RetentionReport {
  versions: PruneVersionsReport;
  scanJobs: { succeeded: number; dead: number };
  repos: PurgeReport;
}

export interface RetentionOptions {
  db: Db;
  jobs: ScanJobs;
  policy: RetentionPolicy;
  logger: Logger;
  dryRun?: boolean;
  now?: () => Date;
}

/** The nightly clean-up: old brain versions with their batches, old finished scan records, and deleted repos whose time is up. */
export async function applyRetention(options: RetentionOptions): Promise<RetentionReport> {
  const { db, jobs, policy, logger } = options;
  const now = (options.now ?? (() => new Date()))().getTime();
  const dryRun = options.dryRun === true;
  const versions = await pruneBrainVersions(db, { keep: policy.brainVersions, dryRun });
  const scanJobs = await jobs.prune({
    succeededBefore: new Date(now - policy.scanJobsDays * DAY_MS),
    deadBefore: new Date(now - policy.deadScanJobsDays * DAY_MS),
    dryRun,
  });
  const repos = await purgeExpiredRepos(db, new Date(now - policy.deletedRepoDays * DAY_MS), {
    dryRun,
  });
  logger.info(
    { dryRun, versions, scanJobs, repos },
    dryRun ? 'retention dry run' : 'retention applied',
  );
  return { versions, scanJobs, repos };
}
