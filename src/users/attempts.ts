import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';

export type AttemptKind = 'username' | 'ip';

/** Failed sign-ins allowed in one window, per username and per address (Security, Throttling). */
export const ATTEMPT_LIMITS: Record<AttemptKind, number> = { username: 10, ip: 50 };
export const ATTEMPT_WINDOW_MS = 15 * 60_000;

const keyOf = (kind: AttemptKind, value: string): string =>
  createHash('sha256').update(`${kind}:${value}`).digest('hex');

/**
 * Failed-attempt counters in a fixed window, for names that do not exist as well as those that
 * do, so the counter itself does not reveal which accounts exist. Only a hash of the username or
 * address is stored. MongoDB removes a counter once its window has passed.
 */
export class AttemptStore {
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    options: { now?: () => Date } = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /** Seconds to wait when any of the given keys is over its limit; `undefined` when none is. */
  async retryAfterSeconds(
    subjects: readonly { kind: AttemptKind; value: string | undefined }[],
  ): Promise<number | undefined> {
    const now = this.now();
    let wait: number | undefined;
    for (const { kind, value } of subjects) {
      if (value === undefined) continue;
      const found = await this.counters().findOne({ kind, key: keyOf(kind, value) });
      if (found === null) continue;
      const expiresAt = found['expiresAt'] as Date;
      if (expiresAt <= now || (found['count'] as number) < ATTEMPT_LIMITS[kind]) continue;
      const seconds = Math.ceil((expiresAt.getTime() - now.getTime()) / 1_000);
      wait = Math.max(wait ?? 0, seconds);
    }
    return wait;
  }

  async recordFailure(kind: AttemptKind, value: string): Promise<void> {
    const now = this.now();
    const key = keyOf(kind, value);
    await this.counters().deleteOne({ kind, key, expiresAt: { $lte: now } });
    await this.counters().updateOne(
      { kind, key },
      {
        $inc: { count: 1 },
        $setOnInsert: {
          schemaVersion: DOCUMENT_SCHEMA_VERSION,
          windowStart: now,
          expiresAt: new Date(now.getTime() + ATTEMPT_WINDOW_MS),
        },
      },
      { upsert: true },
    );
  }

  async clear(kind: AttemptKind, value: string): Promise<void> {
    await this.counters().deleteOne({ kind, key: keyOf(kind, value) });
  }

  private counters() {
    return this.db.collection(COLLECTIONS.authAttempts);
  }
}
