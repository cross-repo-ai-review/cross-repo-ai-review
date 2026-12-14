import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/**
 * `notice_log` keeps one row per notice sent (provider repo, PR, head commit, channel), so a review
 * that is run again does not tell the channel twice. Rows are dropped after 30 days.
 */
export const noticeIndexes: Migration = {
  id: '0017-notice-indexes',
  async up(db: Db) {
    await db
      .collection(COLLECTIONS.noticeLog)
      .createIndex({ at: 1 }, { expireAfterSeconds: 30 * 24 * 3600 }, {});
  },
};
