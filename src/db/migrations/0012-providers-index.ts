import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/** A provider is named once; the role mapping is a single document and needs no index. */
export const providersIndex: Migration = {
  id: '0012-providers-index',
  async up(db: Db) {
    await db.collection(COLLECTIONS.providers).createIndex({ name: 1 }, { unique: true }, {});
  },
};
