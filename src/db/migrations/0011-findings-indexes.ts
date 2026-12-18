import type { Db } from 'mongodb';
import { COLLECTIONS } from '../collections.js';
import type { Migration } from './index.js';

/** A fingerprint is held once per run; the second index finds the comment an earlier push of a PR made. */
export const findingsIndexes: Migration = {
  id: '0011-findings-indexes',
  async up(db: Db) {
    const findings = db.collection(COLLECTIONS.findings);
    await findings.createIndex(
      { repo: 1, pr: 1, headSha: 1, fingerprint: 1 },
      { unique: true },
      {},
    );
    await findings.createIndex({ repo: 1, pr: 1, fingerprint: 1, createdAt: -1 });
  },
};
