import type { Logger } from 'pino';
import type { AuditLog } from '../audit/audit-log.js';
import { createAudited, type AuditContext } from '../audit/audited.js';
import { actorOf } from '../auth/service.js';
import type { Role } from '../auth/roles.js';
import type { SessionStore } from '../auth/sessions.js';
import { AppError } from '../lib/errors.js';
import { decodeOffset, nextCursorOf, type ListQuery } from '../lib/list-query.js';
import type { MailService } from '../mail/service.js';
import { renderCredentialsMessage } from '../mail/templates.js';
import { EmailNotConfiguredError } from '../mail/types.js';
import { generateTemporaryPassword, type PasswordHasher } from './password.js';
import { normalizeUsername, type UserRecord, type UserSort, type UserStore } from './store.js';

/** A temporary password works for this long (Security, Temporary passwords). */
export const TEMPORARY_PASSWORD_TTL_MS = 72 * 3_600_000;
export const MAX_USERS = 1_000;

export class UserNotFoundError extends AppError {
  constructor() {
    super('USER_NOT_FOUND', 'No such person', 404);
  }
}
export class UserExistsError extends AppError {
  constructor() {
    super(
      'USER_EXISTS',
      'That address already has an account; switch it on instead of adding it again',
      409,
    );
  }
}
export class UserLimitError extends AppError {
  constructor() {
    super('USER_LIMIT', `The hub holds at most ${String(MAX_USERS)} accounts`, 409);
  }
}
export class LastAdminError extends AppError {
  constructor() {
    super('LAST_ADMIN', 'That would leave the hub without an enabled admin', 409);
  }
}
export class OwnAccountError extends AppError {
  constructor() {
    super(
      'CANNOT_CHANGE_OWN_ACCOUNT',
      'You cannot change, delete or reset the password of your own account here',
      409,
    );
  }
}
export class UserDisabledError extends AppError {
  constructor() {
    super('USER_DISABLED', 'Switch the account on before sending a new password', 409);
  }
}
export class UserHasNoEmailError extends AppError {
  constructor() {
    super('USER_HAS_NO_EMAIL', 'That account has no email address to send a password to', 409);
  }
}

/** A person as the API shows them: never the hash, never a password. */
export interface UserView {
  id: string;
  username: string;
  email?: string;
  name?: string;
  role: Role;
  enabled: boolean;
  mustChangePassword: boolean;
  tempPasswordExpiresAt?: Date;
  passwordChangedAt?: Date;
  lastSignInAt?: Date;
  createdBy: string;
  createdAt: Date;
}

export interface UsersPage {
  items: UserView[];
  nextCursor: string | null;
  /** How many people match the search, across all pages. */
  total: number;
}

export interface UsersListQuery extends ListQuery {
  sort?: UserSort;
}

export interface UsersService {
  list(query: UsersListQuery): Promise<UsersPage>;
  get(id: string): Promise<UserView>;
  /** Adds a person and emails them a temporary password. Nothing is created if the email cannot be sent. */
  add(input: { email: string; role: Role; name?: string }, ctx: AuditContext): Promise<UserView>;
  update(
    id: string,
    changes: { role?: Role; enabled?: boolean },
    ctx: AuditContext,
  ): Promise<UserView>;
  /** Emails a new temporary password and ends the person's sessions. */
  resetPassword(id: string, ctx: AuditContext): Promise<UserView>;
  /** Deletes the account and ends its sessions. Not your own, and never the last enabled admin. */
  delete(id: string, ctx: AuditContext): Promise<void>;
}

export interface UsersServiceOptions {
  users: UserStore;
  sessions: SessionStore;
  hasher: PasswordHasher;
  mail: Pick<MailService, 'settings' | 'send'>;
  audit: AuditLog;
  logger: Logger;
  /** Where people sign in; named in the email. */
  publicUrl: string;
  now?: () => Date;
}

export function createUsersService(options: UsersServiceOptions): UsersService {
  const { users, sessions, hasher, mail } = options;
  const audited = createAudited(options.audit, options.logger);
  const now = options.now ?? (() => new Date());

  const found = async (id: string): Promise<UserRecord> => {
    const user = await users.findById(id);
    if (user === undefined) throw new UserNotFoundError();
    return user;
  };
  const isSelf = (user: UserRecord, ctx: AuditContext) => ctx.actor === actorOf(user);

  /**
   * Makes a temporary password and emails it before anything is stored, so a message that cannot
   * be sent leaves nothing behind: no account nobody can open, no password nobody knows.
   */
  const issue = async (
    kind: 'welcome' | 'reset',
    person: { username: string; email: string; name?: string },
  ) => {
    if ((await mail.settings()) === undefined) throw new EmailNotConfiguredError();
    const password = generateTemporaryPassword();
    const expiresAt = new Date(now().getTime() + TEMPORARY_PASSWORD_TTL_MS);
    const passwordHash = await hasher.hash(password);
    await mail.send(
      renderCredentialsMessage({
        kind,
        to: person.email,
        ...(person.name !== undefined && { name: person.name }),
        username: person.username,
        temporaryPassword: password,
        signInUrl: options.publicUrl,
        expiresAt,
      }),
    );
    return { passwordHash, expiresAt };
  };

  return {
    async list({ limit, cursor, q, sort, order }) {
      const offset = decodeOffset(cursor);
      const [found, total] = await Promise.all([
        users.list({
          limit,
          offset,
          ...(q !== undefined && { q }),
          ...(sort !== undefined && { sort }),
          ...(order !== undefined && { order }),
        }),
        users.countMatching(q),
      ]);
      return {
        items: found.map(viewOf),
        nextCursor: nextCursorOf(offset, found.length, total),
        total,
      };
    },

    async get(id) {
      return viewOf(await found(id));
    },

    async add(input, ctx) {
      const email = normalizeUsername(input.email);
      return audited(
        ctx,
        {
          action: 'user.add',
          target: { type: 'user', id: email.slice(0, 300) },
          details: { role: input.role },
        },
        async () => {
          if ((await mail.settings()) === undefined) throw new EmailNotConfiguredError();
          if ((await users.findByUsername(email)) !== undefined) throw new UserExistsError();
          if ((await users.count()) >= MAX_USERS) throw new UserLimitError();
          const { passwordHash, expiresAt } = await issue('welcome', {
            username: email,
            email,
            ...(input.name !== undefined && { name: input.name }),
          });
          const created = await users.create({
            username: email,
            ...(input.name !== undefined && { name: input.name }),
            role: input.role,
            passwordHash,
            tempPasswordExpiresAt: expiresAt,
            createdBy: ctx.actor,
          });
          if (created === undefined) throw new UserExistsError();
          return viewOf(created);
        },
      );
    },

    async update(id, changes, ctx) {
      const before = await found(id);
      if (isSelf(before, ctx)) throw new OwnAccountError();
      return audited(
        ctx,
        {
          action: 'user.update',
          target: { type: 'user', id: before.username.slice(0, 300) },
          details: {
            changes: {
              ...(changes.role !== undefined && { role: { from: before.role, to: changes.role } }),
              ...(changes.enabled !== undefined && {
                enabled: { from: before.enabled, to: changes.enabled },
              }),
            },
          },
        },
        async () => {
          const result = await users.update(id, changes);
          if (result === undefined) throw new UserNotFoundError();
          if ('lastAdmin' in result) throw new LastAdminError();
          const roleChanged = changes.role !== undefined && changes.role !== before.role;
          const switchedOff = changes.enabled === false && before.enabled;
          // A role is fixed for a session, so a new role or a switched-off account takes effect now.
          if (roleChanged || switchedOff) await sessions.destroyForUser(id);
          return viewOf(result.user);
        },
      );
    },

    async delete(id, ctx) {
      const before = await found(id);
      if (isSelf(before, ctx)) throw new OwnAccountError();
      await audited(
        ctx,
        {
          action: 'user.delete',
          target: { type: 'user', id: before.username.slice(0, 300) },
          details: { role: before.role, enabled: before.enabled },
        },
        async () => {
          const result = await users.delete(id);
          if (result === undefined) throw new UserNotFoundError();
          if ('lastAdmin' in result) throw new LastAdminError();
          await sessions.destroyForUser(id);
        },
      );
    },

    async resetPassword(id, ctx) {
      const before = await found(id);
      if (isSelf(before, ctx)) throw new OwnAccountError();
      return audited(
        ctx,
        {
          action: 'user.reset-password',
          target: { type: 'user', id: before.username.slice(0, 300) },
        },
        async () => {
          if (!before.enabled) throw new UserDisabledError();
          if (before.email === undefined) throw new UserHasNoEmailError();
          const { passwordHash, expiresAt } = await issue('reset', {
            username: before.username,
            email: before.email,
            ...(before.name !== undefined && { name: before.name }),
          });
          await users.setTemporaryPassword(id, passwordHash, expiresAt);
          await sessions.destroyForUser(id);
          return viewOf(await found(id));
        },
      );
    },
  };
}

function viewOf(user: UserRecord): UserView {
  return {
    id: user.id,
    username: user.username,
    ...(user.email !== undefined && { email: user.email }),
    ...(user.name !== undefined && { name: user.name }),
    role: user.role,
    enabled: user.enabled,
    mustChangePassword: user.mustChangePassword,
    ...(user.tempPasswordExpiresAt !== undefined && {
      tempPasswordExpiresAt: user.tempPasswordExpiresAt,
    }),
    ...(user.passwordChangedAt !== undefined && { passwordChangedAt: user.passwordChangedAt }),
    ...(user.lastSignInAt !== undefined && { lastSignInAt: user.lastSignInAt }),
    createdBy: user.createdBy,
    createdAt: user.createdAt,
  };
}
