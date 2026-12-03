import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/**
 * The audit log is read newest first, alone or narrowed by action or target; the scan list is
 * read newest first, alone or for one repo. Each read is a page by (time, id), so each has an
 * index that ends in those two.
 */
export const auditAndListingIndexes: Migration = {
  id: '0007-audit-and-listing-indexes',
  async up(db: Db) {
    const audit = db.collection(COLLECTIONS.auditLog);
    await audit.createIndex({ at: -1, _id: -1 });
    await audit.createIndex({ action: 1, at: -1, _id: -1 });
    await audit.createIndex({ 'target.id': 1, at: -1, _id: -1 });
    const jobs = db.collection(COLLECTIONS.scanJobs);
    await jobs.createIndex({ updatedAt: -1, _id: -1 });
    await jobs.createIndex({ repoId: 1, updatedAt: -1, _id: -1 });
    await jobs.createIndex({ status: 1, updatedAt: -1, _id: -1 });
    // Who a repo uses: the buckets are looked up by consumer as well as by provider.
    await db.collection(COLLECTIONS.reverseIndex).createIndex({ consumerRepo: 1 });
  },
};
