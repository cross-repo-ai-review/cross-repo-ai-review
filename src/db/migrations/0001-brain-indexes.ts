import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/** The unique keys and query paths of `repos`, `brain_versions` and `reverse_index`. */
export const brainIndexes: Migration = {
  id: '0001-brain-indexes',
  async up(db: Db) {
    await db.collection(COLLECTIONS.repos).createIndex({ repoId: 1 }, { unique: true }, {});
    // Unique on (repoId, version); descending so "latest version of a repo" is one index seek.
    await db
      .collection(COLLECTIONS.brainVersions)
      .createIndex({ repoId: 1, version: -1 }, { unique: true }, {});
    // The unique key of `reverse_index` is made by 0004, once per contract and consumer repo.
    await db.collection(COLLECTIONS.reverseIndex).createIndex({ providerRepo: 1 });
  },
};
