import { read, type Live } from '../lib/live-value.js';
import { createHash, randomBytes } from 'node:crypto';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { ROLES, type Role } from './roles.js';

/** A session id as the cookie holds it: 32 random bytes, base64url. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** A session is touched at most this often, so a busy page does not write on every request. */
const TOUCH_MS = 60_000;

export const sessionDocSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  /** SHA-256 of the cookie value: the database alone cannot be used to sign in. */
  tokenHash: z.string().length(64),
  /** The user's id. */
  sub: z.string().min(1).max(300),
  /** What the person signed in with; the audit log names them by it. */
  username: z.string().min(1).max(320),
  email: z.string().max(320).optional(),
  /** The address in lower case, to find a person's sessions when their access changes. */
  name: z.string().max(300).optional(),
  role: z.enum(ROLES),
  /** Sent by the UI on every change, so a change can only come from a page the hub served. */
  csrfToken: z.string().min(1),
  createdAt: z.date(),
  lastSeenAt: z.date(),
  /** The end of the session if nothing happens: slides forward, never past `createdAt` + the maximum. */
  expiresAt: z.date(),
});

export interface Identity {
  sub: string;
  username: string;
  email?: string;
  name?: string;
}

export interface SessionView extends Identity {
  role: Role;
  /** True while the person still has to choose a password; read from the account, not the session. */
  mustChangePassword: boolean;
  csrfToken: string;
  createdAt: Date;
  expiresAt: Date;
}

export interface SessionOptions {
  /** A session ends after this long without a request. Read at each use, so a change applies to the next request. */
  idleMs: Live<number>;
  /** A session ends this long after sign-in, whatever happens. Read at each use: lowering it ends older sessions at once. */
  maxMs: Live<number>;
  now?: () => Date;
}

export const hashOf = (value: string): string => createHash('sha256').update(value).digest('hex');
export const randomToken = (): string => randomBytes(32).toString('base64url');

/**
 * Server-side sessions: the browser holds only a random id, so a session can be ended at any
 * time and a stolen database copy holds nothing that can be replayed.
 */
export class SessionStore {
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    private readonly options: SessionOptions,
  ) {
    this.now = options.now ?? (() => new Date());
  }

  async create(
    identity: Identity,
    role: Role,
  ): Promise<{ sessionId: string; session: SessionView }> {
    const now = this.now();
    const sessionId = randomToken();
    const doc = sessionDocSchema.parse({
      schemaVersion: DOCUMENT_SCHEMA_VERSION,
      tokenHash: hashOf(sessionId),
      sub: identity.sub,
      username: identity.username,
      ...(identity.email !== undefined && { email: identity.email }),
      ...(identity.name !== undefined && { name: identity.name }),
      role,
      csrfToken: randomToken(),
      createdAt: now,
      lastSeenAt: now,
      expiresAt: this.expiry(now, now),
    });
    await this.sessions().insertOne({ ...doc });
    return { sessionId, session: viewOf(doc) };
  }

  /** The session behind a cookie value, or undefined if it is unknown, malformed, or over. */
  async get(sessionId: string | undefined): Promise<SessionView | undefined> {
    if (sessionId === undefined || !SESSION_ID_PATTERN.test(sessionId)) return undefined;
    const tokenHash = hashOf(sessionId);
    const found = await this.sessions().findOne({ tokenHash });
    if (found === null) return undefined;
    const doc = sessionDocSchema.parse(found);
    const now = this.now();
    // The database removes expired sessions within a minute or so; the time is checked here too.
    if (doc.expiresAt <= now || doc.createdAt.getTime() + read(this.options.maxMs) <= now.getTime())
      return undefined;
    if (now.getTime() - doc.lastSeenAt.getTime() < TOUCH_MS) return viewOf(doc);
    const expiresAt = this.expiry(doc.createdAt, now);
    await this.sessions().updateOne(
      { tokenHash, expiresAt: { $gt: now } },
      { $set: { lastSeenAt: now, expiresAt } },
    );
    return viewOf({ ...doc, lastSeenAt: now, expiresAt });
  }

  /** Ends a session. True if there was one. */
  async destroy(sessionId: string): Promise<boolean> {
    if (!SESSION_ID_PATTERN.test(sessionId)) return false;
    const { deletedCount } = await this.sessions().deleteOne({ tokenHash: hashOf(sessionId) });
    return deletedCount === 1;
  }

  /**
   * Ends every `auditor` session of a person, found by address. Their access came from a grant
   * that is gone, so they must sign in again (and get whatever their groups allow). Returns how many.
   */
  /** Ends every session of a person, or all but one. Returns how many ended. */
  async destroyForUser(sub: string, except?: string): Promise<number> {
    const keep =
      except !== undefined && SESSION_ID_PATTERN.test(except)
        ? { tokenHash: { $ne: hashOf(except) } }
        : {};
    const { deletedCount } = await this.sessions().deleteMany({ sub, ...keep });
    return deletedCount;
  }

  private expiry(createdAt: Date, activeAt: Date): Date {
    return new Date(
      Math.min(
        createdAt.getTime() + read(this.options.maxMs),
        activeAt.getTime() + read(this.options.idleMs),
      ),
    );
  }

  private sessions() {
    return this.db.collection(COLLECTIONS.sessions);
  }
}

function viewOf(doc: z.infer<typeof sessionDocSchema>, mustChangePassword = false): SessionView {
  return {
    sub: doc.sub,
    username: doc.username,
    ...(doc.email !== undefined && { email: doc.email }),
    ...(doc.name !== undefined && { name: doc.name }),
    role: doc.role,
    mustChangePassword,
    csrfToken: doc.csrfToken,
    createdAt: doc.createdAt,
    expiresAt: doc.expiresAt,
  };
}
