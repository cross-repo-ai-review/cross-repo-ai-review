import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/**
 * The batches of a brain version are read by (repoId, version, writeId); the full key also
 * makes a repeated batch impossible, so a retried write cannot double an entry.
 */
export const brainEntriesIndex: Migration = {
  id: '0003-brain-entries-index',
  async up(db: Db) {
    await db
      .collection(COLLECTIONS.brainEntries)
      .createIndex({ repoId: 1, version: 1, writeId: 1, section: 1, seq: 1 }, { unique: true }, {});
  },
};
