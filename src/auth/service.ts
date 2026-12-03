import type { Logger } from 'pino';
import { createAudited, type Audited } from '../audit/audited.js';
import type { AuditLog } from '../audit/audit-log.js';
import type { AttemptKind, AttemptStore } from '../users/attempts.js';
import { passwordProblem, type PasswordHasher } from '../users/password.js';
import { normalizeUsername, type UserRecord, type UserStore } from '../users/store.js';
import {
  CurrentPasswordWrongError,
  InvalidCredentialsError,
  PasswordTooWeakError,
  TooManyAttemptsError,
} from './errors.js';
import type { SessionStore, SessionView } from './sessions.js';

/** The audit actor for a signed-in person, for example `user:alice@acme.com` or `user:admin`. */
export function actorOf(person: { username: string }): string {
  return `user:${person.username}`.slice(0, 200);
}

export interface RequestInfo {
  requestId: string;
  ip?: string;
}

export interface SignedIn {
  sessionId: string;
  session: SessionView;
}

export interface AuthService {
  signIn(input: { username: string; password: string }, request: RequestInfo): Promise<SignedIn>;
  /** The session behind a cookie value, with its account's current state; `undefined` if none. */
  session(sessionId: string | undefined): Promise<SessionView | undefined>;
  logout(sessionId: string, session: SessionView, request: RequestInfo): Promise<void>;
  /** Replaces the password, ends every other session of the person and starts a fresh one. */
  changePassword(
    input: {
      sessionId: string;
      session: SessionView;
      currentPassword: string;
      newPassword: string;
    },
    request: RequestInfo,
  ): Promise<SignedIn>;
}

/** For tests of routes that only need to know nobody is signed in. */
export const noSessions: AuthService = {
  signIn: () => Promise.reject(new InvalidCredentialsError()),
  session: () => Promise.resolve(undefined),
  logout: () => Promise.resolve(),
  changePassword: () => Promise.reject(new InvalidCredentialsError()),
};

export interface AuthOptions {
  users: UserStore;
  sessions: SessionStore;
  attempts: AttemptStore;
  hasher: PasswordHasher;
  audit: AuditLog;
  logger: Logger;
  now?: () => Date;
}

export function createAuthService(options: AuthOptions): AuthService {
  const { users, sessions, attempts, hasher } = options;
  const audited: Audited = createAudited(options.audit, options.logger);
  const now = options.now ?? (() => new Date());

  // Verified against this when the name is unknown, so a missing account still costs one hash.
  const dummyHash = hasher.hash('not-a-password-of-anyone');

  const throttled = async (username: string, ip: string | undefined): Promise<void> => {
    const wait = await attempts.retryAfterSeconds([
      { kind: 'username', value: username },
      { kind: 'ip', value: ip },
    ]);
    if (wait !== undefined) throw new TooManyAttemptsError(wait);
  };

  const failed = async (username: string, ip: string | undefined): Promise<void> => {
    const counted: [AttemptKind, string | undefined][] = [
      ['username', username],
      ['ip', ip],
    ];
    for (const [kind, value] of counted)
      if (value !== undefined) await attempts.recordFailure(kind, value);
  };

  const context = (actor: string, request: RequestInfo) => ({
    actor,
    requestId: request.requestId,
    ...(request.ip !== undefined && { ip: request.ip }),
  });

  return {
    async signIn({ username: given, password }, request) {
      const username = normalizeUsername(given);
      await throttled(username, request.ip);
      const user = await users.findByUsername(username);

      return audited(
        context(actorOf({ username }), request),
        { action: 'auth.signin', target: { type: 'user', id: username.slice(0, 300) } },
        async () => {
          const matches = await hasher.verify(password, user?.passwordHash ?? (await dummyHash));
          if (user === undefined || !user.enabled || !matches || temporaryExpired(user, now())) {
            await failed(username, request.ip);
            throw new InvalidCredentialsError();
          }
          await attempts.clear('username', username);
          await users.recordSignIn(
            user.id,
            hasher.needsRehash(user.passwordHash) ? await hasher.hash(password) : undefined,
          );
          const created = await sessions.create(
            {
              sub: user.id,
              username: user.username,
              ...(user.email !== undefined && { email: user.email }),
              ...(user.name !== undefined && { name: user.name }),
            },
            user.role,
          );
          return {
            sessionId: created.sessionId,
            session: { ...created.session, mustChangePassword: user.mustChangePassword },
          };
        },
      );
    },

    async session(sessionId) {
      const session = await sessions.get(sessionId);
      if (session === undefined) return undefined;
      const user = await users.findById(session.sub);
      if (user === undefined || !user.enabled) return undefined;
      return { ...session, mustChangePassword: user.mustChangePassword };
    },

    async logout(sessionId, session, request) {
      await audited(
        context(actorOf(session), request),
        { action: 'auth.signout', target: { type: 'user', id: session.username.slice(0, 300) } },
        () => sessions.destroy(sessionId),
      );
    },

    async changePassword({ session, currentPassword, newPassword }, request) {
      await throttled(session.username, request.ip);
      const user = await users.findById(session.sub);
      if (user === undefined || !user.enabled) throw new InvalidCredentialsError();

      return audited(
        context(actorOf(session), request),
        {
          action: 'user.password-change',
          target: { type: 'user', id: session.username.slice(0, 300) },
        },
        async () => {
          if (!(await hasher.verify(currentPassword, user.passwordHash))) {
            await failed(session.username, request.ip);
            throw new CurrentPasswordWrongError();
          }
          const problem = passwordProblem(newPassword, {
            username: user.username,
            current: currentPassword,
          });
          if (problem !== undefined) throw new PasswordTooWeakError(problem);

          await users.setChosenPassword(user.id, await hasher.hash(newPassword));
          await attempts.clear('username', session.username);
          // A new password ends every session, this one too: the person gets a fresh cookie.
          await sessions.destroyForUser(user.id);
          const created = await sessions.create(
            {
              sub: user.id,
              username: user.username,
              ...(user.email !== undefined && { email: user.email }),
              ...(user.name !== undefined && { name: user.name }),
            },
            user.role,
          );
          return {
            sessionId: created.sessionId,
            session: { ...created.session, mustChangePassword: false },
          };
        },
      );
    },
  };
}

function temporaryExpired(user: UserRecord, at: Date): boolean {
  return user.tempPasswordExpiresAt !== undefined && user.tempPasswordExpiresAt <= at;
}
