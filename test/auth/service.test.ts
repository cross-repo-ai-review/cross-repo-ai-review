import { Writable } from 'node:stream';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, type AuditEntry } from '../../src/audit/audit-log.js';
import {
  CurrentPasswordWrongError,
  InvalidCredentialsError,
  PasswordTooWeakError,
  TooManyAttemptsError,
} from '../../src/auth/errors.js';
import { createAuthService, type AuthService } from '../../src/auth/service.js';
import { SessionStore } from '../../src/auth/sessions.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createLogger } from '../../src/lib/logger.js';
import { ATTEMPT_LIMITS, AttemptStore } from '../../src/users/attempts.js';
import { createPasswordHasher, type PasswordHasher } from '../../src/users/password.js';
import { UserStore } from '../../src/users/store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const REQUEST = { requestId: 'req-1', ip: '203.0.113.7' };
const SECRET = 'a long enough password 1';
const MIN = 60_000;

describe('signing in with a local account', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let clock: number;
  let hasher: PasswordHasher;
  let verifications: number;
  let users: UserStore;
  let sessions: SessionStore;
  let audit: AuditLog;
  let auth: AuthService;
  let logs: string;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  const now = () => new Date(clock);

  beforeEach(async () => {
    db = client.db('auth-service');
    await emptyDatabase(db);
    await runMigrations(db);
    clock = Date.parse('2026-11-10T10:00:00Z');
    const real = createPasswordHasher({ N: 2 ** 10, r: 8, p: 1 });
    verifications = 0;
    hasher = {
      ...real,
      verify: (password, stored) => {
        verifications += 1;
        return real.verify(password, stored);
      },
    };
    users = new UserStore(db, { now });
    sessions = new SessionStore(db, { idleMs: 60 * MIN, maxMs: 480 * MIN, now });
    audit = new AuditLog(db, { now });
    logs = '';
    const logger = createLogger(
      'info',
      new Writable({
        write(chunk: Buffer, _enc, done) {
          logs += chunk.toString();
          done();
        },
      }),
    );
    auth = createAuthService({
      users,
      sessions,
      attempts: new AttemptStore(db, { now }),
      hasher,
      audit,
      logger,
      now,
    });
  });

  const addUser = async (
    over: Record<string, unknown> = {},
    password = SECRET,
  ): Promise<string> => {
    const { insertedId } = await db.collection('users').insertOne({
      schemaVersion: 1,
      username: 'alice@acme.com',
      email: 'alice@acme.com',
      name: 'Alice',
      role: 'viewer',
      enabled: true,
      passwordHash: await hasher.hash(password),
      mustChangePassword: false,
      createdBy: 'admin',
      createdAt: now(),
      ...over,
    });
    verifications = 0;
    return insertedId.toHexString();
  };
  const entries = async (): Promise<AuditEntry[]> =>
    (await audit.list({}, { limit: 50 })).items.reverse();
  const signIn = (username: string, password: string, request = REQUEST) =>
    auth.signIn({ username, password }, request);

  describe('signIn', () => {
    it('opens a session for the account, with its role and a CSRF token', async () => {
      const id = await addUser({ role: 'auditor' });
      const { sessionId, session } = await signIn('alice@acme.com', SECRET);
      expect(session).toMatchObject({
        sub: id,
        username: 'alice@acme.com',
        email: 'alice@acme.com',
        name: 'Alice',
        role: 'auditor',
        mustChangePassword: false,
      });
      expect(session.csrfToken.length).toBeGreaterThan(20);
      expect((await auth.session(sessionId))?.sub).toBe(id);
    });

    it('matches the username without regard to case or surrounding spaces', async () => {
      await addUser();
      expect((await signIn('  Alice@ACME.com ', SECRET)).session.username).toBe('alice@acme.com');
    });

    it('tells a person who must still choose a password', async () => {
      await addUser({ mustChangePassword: true });
      const { sessionId, session } = await signIn('alice@acme.com', SECRET);
      expect(session.mustChangePassword).toBe(true);
      expect((await auth.session(sessionId))?.mustChangePassword).toBe(true);
    });

    it('records the sign-in time', async () => {
      await addUser();
      await signIn('alice@acme.com', SECRET);
      expect((await users.findByUsername('alice@acme.com'))?.lastSignInAt).toEqual(now());
    });

    it('rehashes a password stored with a lower cost, so cost can be raised over time', async () => {
      const weak = await createPasswordHasher({ N: 2 ** 8, r: 8, p: 1 }).hash(SECRET);
      await addUser({ passwordHash: weak });
      await signIn('alice@acme.com', SECRET);
      const after = await users.findByUsername('alice@acme.com');
      expect(after?.passwordHash).not.toBe(weak);
      expect(after?.passwordHash.startsWith('scrypt$1024$')).toBe(true);
      expect(await hasher.verify(SECRET, after?.passwordHash ?? '')).toBe(true);
    });

    describe('refuses, with one and the same error', () => {
      it.each([
        ['a wrong password', async () => signIn('alice@acme.com', 'not the password 1')],
        ['an unknown name', async () => signIn('nobody@acme.com', SECRET)],
        ['a disabled account', async () => signIn('off@acme.com', SECRET)],
        ['a temporary password past its expiry', async () => signIn('late@acme.com', SECRET)],
      ])('for %s', async (_label, attempt) => {
        await addUser();
        await addUser({ username: 'off@acme.com', enabled: false });
        await addUser({
          username: 'late@acme.com',
          mustChangePassword: true,
          tempPasswordExpiresAt: new Date(clock - 1),
        });
        await expect(attempt()).rejects.toBeInstanceOf(InvalidCredentialsError);
        await expect(attempt()).rejects.toMatchObject({
          code: 'INVALID_CREDENTIALS',
          status: 401,
          message: 'Wrong username or password',
        });
      });

      it('still hashing for a name that does not exist, so timing does not tell', async () => {
        await addUser();
        await expect(signIn('nobody@acme.com', SECRET)).rejects.toThrow();
        expect(verifications).toBe(1);
        verifications = 0;
        await expect(signIn('alice@acme.com', 'wrong password 123')).rejects.toThrow();
        expect(verifications).toBe(1);
      });

      it('accepts a temporary password up to its expiry', async () => {
        await addUser({ mustChangePassword: true, tempPasswordExpiresAt: new Date(clock + MIN) });
        await expect(signIn('alice@acme.com', SECRET)).resolves.toBeDefined();
      });

      it('creates no session', async () => {
        await expect(signIn('nobody@acme.com', SECRET)).rejects.toThrow();
        expect(await db.collection('sessions').countDocuments()).toBe(0);
      });
    });

    describe('throttling', () => {
      it('blocks a username after ten failures, even for the right password', async () => {
        await addUser();
        for (let i = 0; i < ATTEMPT_LIMITS.username; i += 1)
          await expect(signIn('alice@acme.com', 'wrong password 123')).rejects.toBeInstanceOf(
            InvalidCredentialsError,
          );
        const blocked = signIn('alice@acme.com', SECRET);
        await expect(blocked).rejects.toBeInstanceOf(TooManyAttemptsError);
        await expect(blocked).rejects.toMatchObject({ code: 'TOO_MANY_ATTEMPTS', status: 429 });
        await expect(signIn('alice@acme.com', SECRET)).rejects.toMatchObject({
          retryAfterSeconds: 15 * 60,
        });
      });

      it('lets the person in again once the window has passed', async () => {
        await addUser();
        for (let i = 0; i < ATTEMPT_LIMITS.username; i += 1)
          await expect(signIn('alice@acme.com', 'wrong password 123')).rejects.toThrow();
        clock += 15 * MIN;
        await expect(signIn('alice@acme.com', SECRET)).resolves.toBeDefined();
      });

      it('blocks a name that does not exist in the same way, so it cannot be told apart', async () => {
        for (let i = 0; i < ATTEMPT_LIMITS.username; i += 1)
          await expect(signIn('ghost@acme.com', SECRET)).rejects.toBeInstanceOf(
            InvalidCredentialsError,
          );
        await expect(signIn('ghost@acme.com', SECRET)).rejects.toBeInstanceOf(TooManyAttemptsError);
      });

      it('blocks an address after fifty failures across many names', async () => {
        for (let i = 0; i < ATTEMPT_LIMITS.ip; i += 1)
          await expect(signIn(`user${String(i)}@acme.com`, SECRET)).rejects.toBeInstanceOf(
            InvalidCredentialsError,
          );
        await addUser();
        await expect(signIn('alice@acme.com', SECRET)).rejects.toBeInstanceOf(TooManyAttemptsError);
        await expect(
          signIn('alice@acme.com', SECRET, { requestId: 'r', ip: '198.51.100.1' }),
        ).resolves.toBeDefined();
      });

      it('forgets earlier failures after a success', async () => {
        await addUser();
        for (let i = 0; i < ATTEMPT_LIMITS.username - 1; i += 1)
          await expect(signIn('alice@acme.com', 'wrong password 123')).rejects.toThrow();
        await signIn('alice@acme.com', SECRET);
        for (let i = 0; i < ATTEMPT_LIMITS.username - 1; i += 1)
          await expect(signIn('alice@acme.com', 'wrong password 123')).rejects.toBeInstanceOf(
            InvalidCredentialsError,
          );
      });

      it('does not count a refusal for being blocked as one more failure or audit entry', async () => {
        for (let i = 0; i < ATTEMPT_LIMITS.username; i += 1)
          await expect(signIn('ghost@acme.com', SECRET)).rejects.toThrow();
        const before = (await entries()).length;
        await expect(signIn('ghost@acme.com', SECRET)).rejects.toBeInstanceOf(TooManyAttemptsError);
        expect((await entries()).length).toBe(before);
      });
    });

    describe('audit', () => {
      it('records a sign-in under the person, with the request id and address', async () => {
        await addUser();
        await signIn('alice@acme.com', SECRET);
        expect((await entries())[0]).toMatchObject({
          actor: 'user:alice@acme.com',
          action: 'auth.signin',
          target: { type: 'user', id: 'alice@acme.com' },
          outcome: 'succeeded',
          requestId: 'req-1',
          ip: '203.0.113.7',
        });
      });

      it('records a refusal as a failed attempt with the error code and never the password', async () => {
        await addUser();
        await expect(signIn('alice@acme.com', 'wrong password 123')).rejects.toThrow();
        const [entry] = await entries();
        expect(entry).toMatchObject({
          action: 'auth.signin',
          outcome: 'failed',
          error: { code: 'INVALID_CREDENTIALS' },
        });
        expect(JSON.stringify(await db.collection('audit_log').find().toArray())).not.toContain(
          'wrong password',
        );
      });

      it('does not sign anyone in if the audit entry cannot be written', async () => {
        await addUser();
        const broken = createAuthService({
          users,
          sessions,
          attempts: new AttemptStore(db, { now }),
          hasher,
          audit: { start: () => Promise.reject(new Error('down')) } as unknown as AuditLog,
          logger: createLogger('silent'),
          now,
        });
        await expect(
          broken.signIn({ username: 'alice@acme.com', password: SECRET }, REQUEST),
        ).rejects.toThrow('down');
        expect(await db.collection('sessions').countDocuments()).toBe(0);
      });

      it('names a very long username without breaking the audit entry', async () => {
        const name = `${'a'.repeat(310)}@acme.com`;
        await expect(signIn(name, SECRET)).rejects.toBeInstanceOf(InvalidCredentialsError);
        expect((await entries())[0]?.target.id).toHaveLength(300);
      });
    });
  });

  describe('session', () => {
    it('is gone when the account is disabled, whatever the session says', async () => {
      await addUser();
      const { sessionId } = await signIn('alice@acme.com', SECRET);
      await db
        .collection('users')
        .updateOne({ username: 'alice@acme.com' }, { $set: { enabled: false } });
      expect(await auth.session(sessionId)).toBeUndefined();
    });

    it('is gone when the account no longer exists', async () => {
      await addUser();
      const { sessionId } = await signIn('alice@acme.com', SECRET);
      await db.collection('users').deleteMany({});
      expect(await auth.session(sessionId)).toBeUndefined();
    });

    it('follows the account for must-change, not what it was at sign-in', async () => {
      await addUser();
      const { sessionId } = await signIn('alice@acme.com', SECRET);
      expect((await auth.session(sessionId))?.mustChangePassword).toBe(false);
      await db
        .collection('users')
        .updateOne({ username: 'alice@acme.com' }, { $set: { mustChangePassword: true } });
      expect((await auth.session(sessionId))?.mustChangePassword).toBe(true);
    });

    it('keeps the role the session was made with', async () => {
      await addUser({ role: 'viewer' });
      const { sessionId } = await signIn('alice@acme.com', SECRET);
      await db
        .collection('users')
        .updateOne({ username: 'alice@acme.com' }, { $set: { role: 'admin' } });
      expect((await auth.session(sessionId))?.role).toBe('viewer');
    });

    it('knows nothing of a missing or invented cookie', async () => {
      expect(await auth.session(undefined)).toBeUndefined();
      expect(await auth.session('x'.repeat(43))).toBeUndefined();
    });
  });

  describe('logout', () => {
    it('ends the session and records it', async () => {
      await addUser();
      const { sessionId, session } = await signIn('alice@acme.com', SECRET);
      await auth.logout(sessionId, session, { ...REQUEST, requestId: 'req-2' });
      expect(await auth.session(sessionId)).toBeUndefined();
      expect((await entries())[1]).toMatchObject({
        actor: 'user:alice@acme.com',
        action: 'auth.signout',
        outcome: 'succeeded',
        requestId: 'req-2',
      });
    });
  });

  describe('changePassword', () => {
    const NEW = 'a brand new password 9';
    const change = async (over: { current?: string; next?: string; username?: string } = {}) => {
      const { sessionId, session } = await signIn(over.username ?? 'alice@acme.com', SECRET);
      return {
        sessionId,
        result: await auth.changePassword(
          {
            sessionId,
            session,
            currentPassword: over.current ?? SECRET,
            newPassword: over.next ?? NEW,
          },
          REQUEST,
        ),
      };
    };

    it('sets the new password, clears must-change and starts a fresh session', async () => {
      await addUser({ mustChangePassword: true, tempPasswordExpiresAt: new Date(clock + MIN) });
      const { sessionId, result } = await change();
      expect(result.session.mustChangePassword).toBe(false);
      expect(result.sessionId).not.toBe(sessionId);
      expect(result.session.csrfToken).toBeTruthy();
      const user = await users.findByUsername('alice@acme.com');
      expect(user).toMatchObject({ mustChangePassword: false });
      expect(user?.tempPasswordExpiresAt).toBeUndefined();
      expect(await hasher.verify(NEW, user?.passwordHash ?? '')).toBe(true);
      await expect(signIn('alice@acme.com', NEW)).resolves.toBeDefined();
      await expect(signIn('alice@acme.com', SECRET)).rejects.toBeInstanceOf(
        InvalidCredentialsError,
      );
    });

    it("ends every session of the person, the old one included, and no one else's", async () => {
      await addUser();
      await addUser({ username: 'bob@acme.com' });
      const other = await signIn('alice@acme.com', SECRET);
      const bob = await signIn('bob@acme.com', SECRET);
      const { sessionId, result } = await change();
      expect(await auth.session(sessionId)).toBeUndefined();
      expect(await auth.session(other.sessionId)).toBeUndefined();
      expect(await auth.session(result.sessionId)).toBeDefined();
      expect(await auth.session(bob.sessionId)).toBeDefined();
    });

    it('refuses a wrong current password, changes nothing and counts the failure', async () => {
      await addUser();
      await expect(change({ current: 'not my password 12' })).rejects.toBeInstanceOf(
        CurrentPasswordWrongError,
      );
      await expect(signIn('alice@acme.com', SECRET)).resolves.toBeDefined();
    });

    it('answers a wrong current password with 403, never 401, so a client does not think the session ended', async () => {
      await addUser();
      await expect(change({ current: 'not my password 12' })).rejects.toMatchObject({
        code: 'CURRENT_PASSWORD_WRONG',
        status: 403,
      });
    });

    it.each([
      ['too short', 'short one 1', /at least 12/],
      ['the username', 'alice@acme.com', /username/],
      ['the same as the current one', SECRET, /different/],
    ])('refuses a new password that is %s, and explains', async (_label, next, reason) => {
      await addUser();
      await expect(change({ next })).rejects.toBeInstanceOf(PasswordTooWeakError);
      await expect(change({ next })).rejects.toThrow(reason);
      await expect(signIn('alice@acme.com', SECRET)).resolves.toBeDefined();
    });

    it('stops guessing the current password after ten failures', async () => {
      await addUser();
      const { sessionId, session } = await signIn('alice@acme.com', SECRET);
      for (let i = 0; i < ATTEMPT_LIMITS.username; i += 1)
        await expect(
          auth.changePassword(
            { sessionId, session, currentPassword: 'guess number one', newPassword: NEW },
            REQUEST,
          ),
        ).rejects.toBeInstanceOf(CurrentPasswordWrongError);
      await expect(
        auth.changePassword(
          { sessionId, session, currentPassword: SECRET, newPassword: NEW },
          REQUEST,
        ),
      ).rejects.toBeInstanceOf(TooManyAttemptsError);
    });

    it('records the change under the person and never the passwords', async () => {
      await addUser();
      await change();
      const all = await entries();
      expect(all.find((e) => e.action === 'user.password-change')).toMatchObject({
        actor: 'user:alice@acme.com',
        target: { type: 'user', id: 'alice@acme.com' },
        outcome: 'succeeded',
      });
      const text = JSON.stringify(await db.collection('audit_log').find().toArray()) + logs;
      expect(text).not.toContain(NEW);
      expect(text).not.toContain(SECRET);
    });

    it('refuses for an account that was disabled meanwhile', async () => {
      await addUser();
      const { sessionId, session } = await signIn('alice@acme.com', SECRET);
      await db
        .collection('users')
        .updateOne({ username: 'alice@acme.com' }, { $set: { enabled: false } });
      await expect(
        auth.changePassword(
          { sessionId, session, currentPassword: SECRET, newPassword: NEW },
          REQUEST,
        ),
      ).rejects.toBeInstanceOf(InvalidCredentialsError);
    });
  });
});
