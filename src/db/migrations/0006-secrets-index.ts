import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/** One document per secret name. */
export const secretsIndex: Migration = {
  id: '0006-secrets-index',
  async up(db: Db) {
    await db.collection(COLLECTIONS.secrets).createIndex({ name: 1 }, { unique: true }, {});
  },
};
