import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/** One control record per repo; the lock lives on it, so the key must be unique. */
export const brainsIndex: Migration = {
  id: '0002-brains-index',
  async up(db: Db) {
    await db.collection(COLLECTIONS.brains).createIndex({ repoId: 1 }, { unique: true }, {});
  },
};
