import { MongoServerError, ObjectId, type Db, type Filter } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { ROLES, type Role } from '../auth/roles.js';
import { containing, sortBy, type SortOrder } from '../lib/list-query.js';
import type { PasswordHasher } from './password.js';

export const USER_SORTS = [
  'username',
  'name',
  'role',
  'status',
  'lastSignInAt',
  'createdAt',
] as const;
export type UserSort = (typeof USER_SORTS)[number];
/** `status` sorts by whether the account is switched on. */
const SORT_FIELDS: Record<UserSort, string> = {
  username: 'username',
  name: 'name',
  role: 'role',
  status: 'enabled',
  lastSignInAt: 'lastSignInAt',
  createdAt: 'createdAt',
};

/** The email address is the username, so searching the username finds by address too. */
function matching(q: string | undefined): Filter<Record<string, unknown>> {
  if (q === undefined) return {};
  const re = containing(q);
  return { $or: [{ username: re }, { name: re }] };
}

export const DEFAULT_ADMIN_USERNAME = 'admin';
/** Known to everyone who has read the docs; it only ever opens the change-password screen. */
const DEFAULT_ADMIN_PASSWORD = 'admin';

export const userDocSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  username: z.string().min(1).max(320),
  email: z.string().max(320).optional(),
  name: z.string().max(300).optional(),
  role: z.enum(ROLES),
  enabled: z.boolean(),
  passwordHash: z.string().min(1),
  mustChangePassword: z.boolean(),
  tempPasswordExpiresAt: z.date().optional(),
  passwordChangedAt: z.date().optional(),
  lastSignInAt: z.date().optional(),
  createdBy: z.string().max(200),
  createdAt: z.date(),
});

export interface UserRecord extends z.infer<typeof userDocSchema> {
  id: string;
}

/** Usernames are compared in lower case and without surrounding spaces. */
export const normalizeUsername = (value: string): string => value.trim().toLowerCase();

export interface NewUser {
  /** The email address; it is also the username. */
  username: string;
  name?: string;
  role: Role;
  passwordHash: string;
  tempPasswordExpiresAt: Date;
  createdBy: string;
}

export class UserStore {
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    options: { now?: () => Date } = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Creates the default `admin` account on a hub that has no accounts at all, and only then: it is
   * never a way to repair a lost admin. Two hubs starting together create one, because
   * `username` is unique. Returns whether this call created it.
   */
  async ensureDefaultAdmin(hasher: PasswordHasher): Promise<boolean> {
    if ((await this.users().findOne({}, { projection: { _id: 1 } })) !== null) return false;
    const doc = userDocSchema.parse({
      schemaVersion: DOCUMENT_SCHEMA_VERSION,
      username: DEFAULT_ADMIN_USERNAME,
      role: 'admin',
      enabled: true,
      passwordHash: await hasher.hash(DEFAULT_ADMIN_PASSWORD),
      mustChangePassword: true,
      createdBy: 'system',
      createdAt: this.now(),
    });
    try {
      await this.users().insertOne({ ...doc });
      return true;
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) return false;
      throw error;
    }
  }

  /** True while the default account still has the password everybody knows. */
  async defaultAdminPending(): Promise<boolean> {
    return (
      (await this.users().findOne(
        { username: DEFAULT_ADMIN_USERNAME, createdBy: 'system', mustChangePassword: true },
        { projection: { _id: 1 } },
      )) !== null
    );
  }

  async findByUsername(username: string): Promise<UserRecord | undefined> {
    return recordOf(await this.users().findOne({ username: normalizeUsername(username) }));
  }

  async findById(id: string): Promise<UserRecord | undefined> {
    if (!ObjectId.isValid(id) || id.length !== 24) return undefined;
    return recordOf(await this.users().findOne({ _id: new ObjectId(id) }));
  }

  async count(): Promise<number> {
    return this.users().countDocuments();
  }

  /** People matching `q`, `limit` of them from row `offset`, in the order asked (ties by username). */
  async list(options: {
    limit: number;
    offset?: number;
    q?: string;
    sort?: UserSort;
    order?: SortOrder;
  }): Promise<UserRecord[]> {
    const field = SORT_FIELDS[options.sort ?? 'username'];
    const found = await this.users()
      .find(matching(options.q))
      .sort(sortBy(field, 'username', options.order))
      .skip(options.offset ?? 0)
      .limit(options.limit)
      .toArray();
    return found.flatMap((doc) => recordOf(doc) ?? []);
  }

  /** How many people match `q`, for the paging of a table. */
  async countMatching(q?: string): Promise<number> {
    return this.users().countDocuments(matching(q));
  }

  /** Adds a person. Returns false when the username is taken (also when two admins add it together). */
  async create(input: NewUser): Promise<UserRecord | undefined> {
    const doc = userDocSchema.parse({
      schemaVersion: DOCUMENT_SCHEMA_VERSION,
      username: normalizeUsername(input.username),
      email: normalizeUsername(input.username),
      ...(input.name !== undefined && { name: input.name }),
      role: input.role,
      enabled: true,
      passwordHash: input.passwordHash,
      mustChangePassword: true,
      tempPasswordExpiresAt: input.tempPasswordExpiresAt,
      createdBy: input.createdBy.slice(0, 200),
      createdAt: this.now(),
    });
    try {
      await this.users().insertOne({ ...doc });
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) return undefined;
      throw error;
    }
    return this.findByUsername(doc.username);
  }

  /**
   * Changes a role or switches an account on or off, and never leaves the hub without an enabled
   * admin. The check comes after the change: if it left none, the change is undone and the caller
   * is told. Two admins demoting each other at the same moment may both be refused, but never both
   * succeed, so there is always one admin to sign in as.
   */
  async update(
    id: string,
    changes: { role?: Role; enabled?: boolean },
  ): Promise<{ user: UserRecord } | { lastAdmin: true } | undefined> {
    const before = await this.findById(id);
    if (before === undefined) return undefined;
    const set: Record<string, unknown> = {};
    if (changes.role !== undefined) set['role'] = changes.role;
    if (changes.enabled !== undefined) set['enabled'] = changes.enabled;
    if (Object.keys(set).length === 0) return { user: before };

    const reduces =
      before.role === 'admin' &&
      before.enabled &&
      ((changes.role !== undefined && changes.role !== 'admin') || changes.enabled === false);
    await this.users().updateOne({ _id: new ObjectId(id) }, { $set: set });
    if (reduces && (await this.users().countDocuments({ role: 'admin', enabled: true })) === 0) {
      await this.users().updateOne(
        { _id: new ObjectId(id), ...set },
        { $set: { role: before.role, enabled: before.enabled } },
      );
      return { lastAdmin: true };
    }
    return { user: (await this.findById(id)) as UserRecord };
  }

  /**
   * Deletes an account. Like `update`, it refuses to leave the hub without an enabled admin: the
   * check comes after the delete, and the account is put back if it was the last one.
   */
  async delete(id: string): Promise<{ user: UserRecord } | { lastAdmin: true } | undefined> {
    const before = await this.findById(id);
    if (before === undefined) return undefined;
    const removed = await this.users().findOneAndDelete({ _id: new ObjectId(id) });
    if (removed === null) return undefined;
    const reduces = before.role === 'admin' && before.enabled;
    if (reduces && (await this.users().countDocuments({ role: 'admin', enabled: true })) === 0) {
      await this.users().insertOne(removed);
      return { lastAdmin: true };
    }
    return { user: before };
  }

  /** Replaces the password with a temporary one the person must change before anything else. */
  async setTemporaryPassword(id: string, passwordHash: string, expiresAt: Date): Promise<void> {
    await this.users().updateOne(
      { _id: new ObjectId(id) },
      { $set: { passwordHash, mustChangePassword: true, tempPasswordExpiresAt: expiresAt } },
    );
  }

  async recordSignIn(id: string, rehashed?: string): Promise<void> {
    await this.users().updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          lastSignInAt: this.now(),
          ...(rehashed !== undefined && { passwordHash: rehashed }),
        },
      },
    );
  }

  /** Sets a password chosen by the person, which ends any "must change" state. */
  async setChosenPassword(id: string, passwordHash: string): Promise<void> {
    await this.users().updateOne(
      { _id: new ObjectId(id) },
      {
        $set: { passwordHash, mustChangePassword: false, passwordChangedAt: this.now() },
        $unset: { tempPasswordExpiresAt: '' },
      },
    );
  }

  private users() {
    return this.db.collection(COLLECTIONS.users);
  }
}

function recordOf(found: Record<string, unknown> | null): UserRecord | undefined {
  if (found === null) return undefined;
  const { _id, ...rest } = found;
  return { id: String(_id), ...userDocSchema.parse(rest) };
}

export type { Role };
