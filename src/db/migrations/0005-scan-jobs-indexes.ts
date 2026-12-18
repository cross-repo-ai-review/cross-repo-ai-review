import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/** A scan is identified by its repo, commit and type; the second index lists jobs by state. */
export const scanJobsIndexes: Migration = {
  id: '0005-scan-jobs-indexes',
  async up(db: Db) {
    const jobs = db.collection(COLLECTIONS.scanJobs);
    await jobs.createIndex({ repoId: 1, sha: 1, type: 1 }, { unique: true }, {});
    await jobs.createIndex({ status: 1, updatedAt: -1 });
  },
};
