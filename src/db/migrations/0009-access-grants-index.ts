import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

// The auditor grants of the OpenID Connect design, removed again by 0015.
const LEGACY_ACCESS_GRANTS = 'access_grants';

/** One grant of a kind per person; sessions are also found by the person's address when a grant ends. */
export const accessGrantsIndex: Migration = {
  id: '0009-access-grants-index',
  async up(db: Db) {
    await db
      .collection(LEGACY_ACCESS_GRANTS)
      .createIndex({ kind: 1, email: 1 }, { unique: true }, {});
    await db.collection(COLLECTIONS.sessions).createIndex({ emailKey: 1, role: 1 });
  },
};
