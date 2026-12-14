import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/** The PR a stacked PR is stacked on is found by the branch it was opened from. */
export const reviewRunsStack: Migration = {
  id: '0014-review-runs-stack',
  async up(db: Db) {
    await db
      .collection(COLLECTIONS.reviewRuns)
      .createIndex({ repo: 1, headRef: 1, createdAt: -1 }, { sparse: true }, {});
  },
};
