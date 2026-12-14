import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/**
 * Sessions are found by the hash of their cookie value; logins in progress by the hash of their
 * `state`. Both expire on their own (MongoDB removes a document once `expiresAt` has passed,
 * within about a minute, so readers also check the time).
 */
// The sign-in requests of the OpenID Connect flow, removed again by 0015; the name is kept here
// so a fresh database still goes through this migration unchanged.
const LEGACY_AUTH_REQUESTS = 'auth_requests';

export const sessionsIndexes: Migration = {
  id: '0008-sessions-indexes',
  async up(db: Db) {
    const sessions = db.collection(COLLECTIONS.sessions);
    await sessions.createIndex({ tokenHash: 1 }, { unique: true }, {});
    await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }, {});
    const requests = db.collection(LEGACY_AUTH_REQUESTS);
    await requests.createIndex({ stateHash: 1 }, { unique: true }, {});
    await requests.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }, {});
  },
};
