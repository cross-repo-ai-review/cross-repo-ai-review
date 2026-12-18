import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/**
 * The nightly rollup looks for findings created or changed since its last run (`createdAt`,
 * `outcomeAt`), and the report reads a day range, usually for one repo. One row of
 * `analytics_daily` is one combination of the day and what it is counted by.
 */
export const analyticsIndexes: Migration = {
  id: '0016-analytics-indexes',
  async up(db: Db) {
    const findings = db.collection(COLLECTIONS.findings);
    await findings.createIndex({ createdAt: 1 });
    await findings.createIndex({ outcomeAt: 1 }, { sparse: true }, {});
    const daily = db.collection(COLLECTIONS.analyticsDaily);
    await daily.createIndex(
      {
        date: 1,
        repo: 1,
        providerRepo: 1,
        category: 1,
        kind: 1,
        confidence: 1,
        stage: 1,
        outcome: 1,
      },
      { unique: true, partialFilterExpression: { date: { $exists: true } } },
      {},
    );
    await daily.createIndex(
      { repo: 1, date: 1 },
      { partialFilterExpression: { date: { $exists: true } } },
      {},
    );
  },
};
