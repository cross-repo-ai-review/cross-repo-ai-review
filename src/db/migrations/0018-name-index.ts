import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/**
 * `name_index` holds the names each stored brain version's files use: one
 * document per repo version and name. Unique per repo, version and name, and looked up by name
 * in the versions a review pinned.
 */
export const nameIndexIndexes: Migration = {
  id: '0018-name-index',
  async up(db: Db) {
    const names = db.collection(COLLECTIONS.nameIndex);
    await names.createIndex({ repoId: 1, version: 1, token: 1 }, { unique: true }, {});
    await names.createIndex({ token: 1, repoId: 1, version: 1 });
  },
};
