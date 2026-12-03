import type { Db } from 'mongodb';
import { brainIndexes } from './0001-brain-indexes.js';
import { brainsIndex } from './0002-brains-index.js';
import { brainEntriesIndex } from './0003-brain-entries-index.js';
import { reverseIndexBuckets } from './0004-reverse-index-buckets.js';
import { scanJobsIndexes } from './0005-scan-jobs-indexes.js';
import { secretsIndex } from './0006-secrets-index.js';
import { accessGrantsIndex } from './0009-access-grants-index.js';
import { sessionsIndexes } from './0008-sessions-indexes.js';
import { localAccounts } from './0015-local-accounts.js';
import { analyticsIndexes } from './0016-analytics-indexes.js';
import { noticeIndexes } from './0017-notice-indexes.js';
import { nameIndexIndexes } from './0018-name-index.js';
import { reviewRunsIndexes } from './0010-review-runs-indexes.js';
import { findingsIndexes } from './0011-findings-indexes.js';
import { providersIndex } from './0012-providers-index.js';
import { reviewRunsRecent } from './0013-review-runs-recent.js';
import { reviewRunsStack } from './0014-review-runs-stack.js';
import { auditAndListingIndexes } from './0007-audit-and-listing-indexes.js';

/** A scripted schema change. `up` must be idempotent: running it twice equals running it once. */
export interface Migration {
  id: string;
  up(db: Db): Promise<void>;
}

/** In order. M2 adds a runner that records which ones have been applied. */
export const MIGRATIONS: readonly Migration[] = [
  brainIndexes,
  brainsIndex,
  brainEntriesIndex,
  reverseIndexBuckets,
  scanJobsIndexes,
  secretsIndex,
  auditAndListingIndexes,
  sessionsIndexes,
  accessGrantsIndex,
  reviewRunsIndexes,
  findingsIndexes,
  providersIndex,
  reviewRunsRecent,
  reviewRunsStack,
  localAccounts,
  analyticsIndexes,
  noticeIndexes,
  nameIndexIndexes,
];

export async function runMigrations(db: Db): Promise<void> {
  for (const migration of MIGRATIONS) await migration.up(db);
}
