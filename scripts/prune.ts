import { loadConfig } from '../src/config/env.js';
import { createMongoClient } from '../src/db/mongo.js';
import { ScanJobs } from '../src/jobs/scan-jobs.js';
import { createLogger } from '../src/lib/logger.js';
import { applyRetention } from '../src/maintenance/retention.js';

// Applies the retention policy now, the same clean-up the nightly reconciliation runs.
//   pnpm prune --dry-run    # says what would be removed and removes nothing
//   pnpm prune              # removes it
// The policy comes from RETENTION_BRAIN_VERSIONS, RETENTION_SCAN_JOBS_DAYS and
// RETENTION_DEAD_SCAN_JOBS_DAYS, and RETENTION_DELETED_REPO_DAYS for deleted repos. Brain versions in use are never removed. The audit log is never pruned.

const dryRun = process.argv.includes('--dry-run');
const config = loadConfig(process.env);
const mongo = createMongoClient(config.mongodbUri);
try {
  await mongo.connect();
  const report = await applyRetention({
    db: mongo.db(),
    jobs: new ScanJobs(mongo.db()),
    policy: config.retention,
    logger: createLogger('silent'),
    dryRun,
  });
  const verb = dryRun ? 'would remove' : 'removed';
  console.log(
    `${verb} ${report.versions.versions} brain versions (${report.versions.entries} stored batches) of ${report.versions.repos} repos, ` +
      `${report.scanJobs.succeeded} succeeded and ${report.scanJobs.dead} dead scan records, ` +
      `${report.repos.purged.length} deleted repos (${report.repos.busy.length} waiting for a running scan)`,
  );
  if (dryRun) console.log('nothing was changed (--dry-run)');
} finally {
  await mongo.close();
}
