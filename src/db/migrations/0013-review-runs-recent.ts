import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/** The newest run of every open PR is found by recency, when a review compares itself with the other open PRs. */
export const reviewRunsRecent: Migration = {
  id: '0013-review-runs-recent',
  async up(db: Db) {
    await db.collection(COLLECTIONS.reviewRuns).createIndex({ createdAt: -1 });
  },
};
