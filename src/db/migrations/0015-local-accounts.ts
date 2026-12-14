import { MongoServerError, type Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/**
 * Local accounts replace the OpenID Connect sign-in. The accounts are found by
 * `username`, failed-attempt counters by a hashed key and expire on their own, and what the old
 * design left behind goes: the sign-in requests, the auditor grants, the stored client secret of the identity provider, and every session made for an
 * identity that is not a local account (those have no `username`), so nobody stays signed in as
 * someone the hub no longer knows. Safe to run again.
 */
export const localAccounts: Migration = {
  id: '0015-local-accounts',
  async up(db: Db) {
    await db.collection(COLLECTIONS.users).createIndex({ username: 1 }, { unique: true }, {});
    const attempts = db.collection(COLLECTIONS.authAttempts);
    await attempts.createIndex({ kind: 1, key: 1 }, { unique: true }, {});
    await attempts.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }, {});

    const sessions = db.collection(COLLECTIONS.sessions);
    await sessions.deleteMany({ username: { $exists: false } });
    // People are found by the id in `sub` when their sessions have to end.
    await sessions.createIndex({ sub: 1 });
    // The hub and the worker run the migrations at the same moment, so each removal tolerates the
    // other having done it first (IndexNotFound 27, NamespaceNotFound 26).
    await ignoring([26, 27], () => sessions.dropIndex('emailKey_1_role_1'));

    // The identity provider's client secret has no use any more.
    await db.collection(COLLECTIONS.secrets).deleteOne({ name: 'oidc-client' });

    for (const legacy of ['auth_requests', 'access_grants'])
      await ignoring([26], () => db.dropCollection(legacy));
  },
};

/** Runs `change`, and treats the given MongoDB error codes as "already done". */
async function ignoring(codes: readonly number[], change: () => Promise<unknown>): Promise<void> {
  try {
    await change();
  } catch (error) {
    if (!(error instanceof MongoServerError) || !codes.includes(Number(error.code))) throw error;
  }
}
