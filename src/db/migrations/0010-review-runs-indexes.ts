import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/** One run per PR head (the claim), and a PR's open runs are found by status when a newer head or a close arrives. */
export const reviewRunsIndexes: Migration = {
  id: '0010-review-runs-indexes',
  async up(db: Db) {
    const runs = db.collection(COLLECTIONS.reviewRuns);
    await runs.createIndex({ repo: 1, pr: 1, headSha: 1 }, { unique: true }, {});
    await runs.createIndex({ repo: 1, pr: 1, status: 1 });
  },
};
