import { MongoServerError, type Db } from 'mongodb';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { brainDocSchema, type BrainDoc } from './documents.js';

/**
 * Architecture: Brain lock and versioning. The lease is four heartbeats: a live holder renews it
 * every 30 seconds, and a holder that died lets its repo go after two minutes (it was ten, which
 * the worker load check showed blocks a repo's scans for that long; Bottlenecks).
 */
export const LOCK_TTL_MS = 2 * 60_000;
export const HEARTBEAT_MS = 30_000;

const DUPLICATE_KEY = 11000;

export interface LockTiming {
  ttlMs: number;
  now: Date;
}

/**
 * The writer lock and current-version pointer of every repo's brain, in `brains`. Each method
 * is a single atomic update that is conditioned on who holds the lock; nothing reads, decides
 * and then writes, so two workers can never both believe they hold it (CLAUDE.md: MongoDB).
 */
export class BrainLocks {
  constructor(private readonly db: Db) {}

  async get(repoId: string): Promise<BrainDoc | undefined> {
    const doc = await this.brains().findOne({ repoId });
    return doc === null ? undefined : brainDocSchema.parse(doc);
  }

  /**
   * Takes the lock if nobody holds a live one: the brain is not `updating`, or the holder's
   * lock has expired (a crashed worker). Returns the control record, or undefined when another
   * worker holds it. The first acquisition of a new repo creates its control record.
   */
  async acquire(
    repoId: string,
    workerId: string,
    targetSha: string,
    { ttlMs, now }: LockTiming,
  ): Promise<BrainDoc | undefined> {
    try {
      const doc = await this.brains().findOneAndUpdate(
        { repoId, $or: [{ state: { $ne: 'updating' } }, { lockExpiresAt: { $lt: now } }] },
        {
          $set: {
            state: 'updating',
            lockOwner: workerId,
            lockExpiresAt: new Date(now.getTime() + ttlMs),
            targetSha,
            updatedAt: now,
          },
          $setOnInsert: {
            schemaVersion: DOCUMENT_SCHEMA_VERSION,
            currentVersion: 0,
            commitSha: null,
            createdAt: now,
          },
        },
        { upsert: true, returnDocument: 'after' },
      );
      return doc === null ? undefined : brainDocSchema.parse(doc);
    } catch (error) {
      // The record exists and its lock is live: the upsert tried to insert a second one.
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY) return undefined;
      throw error;
    }
  }

  /** Extends the lock. False means this worker no longer holds it. */
  async heartbeat(repoId: string, workerId: string, { ttlMs, now }: LockTiming): Promise<boolean> {
    const result = await this.brains().updateOne(
      { repoId, lockOwner: workerId, state: 'updating' },
      { $set: { lockExpiresAt: new Date(now.getTime() + ttlMs), updatedAt: now } },
    );
    return result.matchedCount === 1;
  }

  /**
   * Makes a version current and releases the lock in one atomic update, conditioned on this
   * worker still holding it, so a worker whose lock expired cannot overwrite a newer one.
   */
  async switchTo(
    repoId: string,
    workerId: string,
    version: number,
    commitSha: string,
    now: Date,
  ): Promise<boolean> {
    const result = await this.brains().updateOne(
      { repoId, lockOwner: workerId, state: 'updating' },
      {
        $set: {
          currentVersion: version,
          commitSha,
          state: 'fresh',
          lockOwner: null,
          lockExpiresAt: null,
          targetSha: null,
          updatedAt: now,
        },
      },
    );
    return result.matchedCount === 1;
  }

  /**
   * Releases the lock without changing the current version. `stale` marks a failed update;
   * `restore` goes back to `fresh` if there is a current version to read, else `stale`.
   */
  async release(
    repoId: string,
    workerId: string,
    to: 'stale' | 'restore',
    now: Date,
  ): Promise<boolean> {
    const state =
      to === 'stale' ? 'stale' : { $cond: [{ $gt: ['$currentVersion', 0] }, 'fresh', 'stale'] };
    const result = await this.brains().updateOne(
      { repoId, lockOwner: workerId, state: 'updating' },
      [{ $set: { state, lockOwner: null, lockExpiresAt: null, updatedAt: now } }],
    );
    return result.matchedCount === 1;
  }

  private brains() {
    return this.db.collection(COLLECTIONS.brains);
  }
}
