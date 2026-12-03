import type { Express } from 'express';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { createAuthService } from '../../src/auth/service.js';
import { SessionStore } from '../../src/auth/sessions.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createLogger } from '../../src/lib/logger.js';
import type { HubService } from '../../src/services/hub.js';
import { ATTEMPT_LIMITS, AttemptStore } from '../../src/users/attempts.js';
import { createPasswordHasher } from '../../src/users/password.js';
import { UserStore } from '../../src/users/store.js';
import { createTestApp, testConfig } from '../helpers/app.js';
import { emptyDatabase } from '../helpers/mongo.js';

const PLAIN = 'http://localhost:3000';
const SECURE = 'https://hub.example.com';
const PASSWORD = 'a long enough password 1';
const NEW = 'a brand new password 9';
const hasher = createPasswordHasher({ N: 2 ** 10, r: 8, p: 1 });
interface Me {
  csrfToken: string;
  mustChangePassword: boolean;
}
interface Failure {
  error: { code: string; message: string };
}
const page = { items: [], nextCursor: null, total: 0 };
const hub: HubService = {
  deletionPreview: () => Promise.reject(new Error('unused')),
  getRecommendedPrompt: () => Promise.reject(new Error('unused')),
  listRepos: () => Promise.resolve(page),
  getRepo: () => Promise.reject(new Error('unused')),
  listVersions: () => Promise.reject(new Error('unused')),
  listReviews: () => Promise.reject(new Error('unused')),
  getReview: () => Promise.reject(new Error('unused')),
  listProblems: () => Promise.reject(new Error('unused')),
  listContracts: () => Promise.reject(new Error('unused')),
  listScans: () => Promise.reject(new Error('unused')),
  listAudit: () => Promise.reject(new Error('unused')),
  suggestRepos: () => Promise.reject(new Error('unused')),
};

/** The `name=value` of a Set-Cookie header, ready to send back. */
const cookieOf = (res: request.Response, name: string): string | undefined => {
  const header = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
  return header.find((c) => c.startsWith(`${name}=`))?.split(';')[0];
};
const rawCookie = (res: request.Response, name: string): string =>
  ((res.headers['set-cookie'] as unknown as string[] | undefined) ?? []).find((c) =>
    c.startsWith(`${name}=`),
  ) ?? '';

describe('signing in over HTTP', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let users: UserStore;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  const appFor = (publicUrl = PLAIN, secure = false): Express =>
    createTestApp({
      hub,
      auth: createAuthService({
        users,
        sessions: new SessionStore(db, { idleMs: 3_600_000, maxMs: 28_800_000 }),
        attempts: new AttemptStore(db),
        hasher,
        audit: new AuditLog(db),
        logger: createLogger('silent'),
      }),
      config: {
        publicUrl,
        bodyLimit: '16kb',
        session: { idleMs: 3_600_000, maxMs: 28_800_000, cookieSecure: secure },
      },
    });

  beforeEach(async () => {
    db = client.db('auth-http');
    await emptyDatabase(db);
    await runMigrations(db);
    users = new UserStore(db);
    await db.collection('users').insertOne({
      schemaVersion: 1,
      username: 'alice@acme.com',
      email: 'alice@acme.com',
      name: 'Alice',
      role: 'viewer',
      enabled: true,
      passwordHash: await hasher.hash(PASSWORD),
      mustChangePassword: false,
      createdBy: 'admin',
      createdAt: new Date(),
    });
  });

  const signIn = (app: Express, username = 'alice@acme.com', password = PASSWORD) =>
    request(app).post('/auth/sign-in').send({ username, password });
  const signedIn = async (app: Express, username?: string, password?: string) => {
    const res = await signIn(app, username, password);
    return {
      res,
      cookie: cookieOf(res, 'crr_session') ?? '',
      csrf: (res.body as { csrfToken: string }).csrfToken,
    };
  };

  describe('the cookie of a login', () => {
    it('lasts as long as the longest login is now, read at each sign-in', async () => {
      let maxMs = 28_800_000;
      const app = createTestApp({
        hub,
        auth: createAuthService({
          users,
          sessions: new SessionStore(db, { idleMs: 3_600_000, maxMs: () => maxMs }),
          attempts: new AttemptStore(db),
          hasher,
          audit: new AuditLog(db),
          logger: createLogger('silent'),
        }),
        config: {
          publicUrl: PLAIN,
          bodyLimit: '16kb',
          session: { idleMs: 3_600_000, maxMs: 28_800_000, cookieSecure: false },
        },
        live: () => ({
          ...testConfig,
          publicUrl: PLAIN,
          session: { idleMs: 3_600_000, maxMs, cookieSecure: false },
        }),
      });
      expect(rawCookie(await signIn(app), 'crr_session')).toMatch(/Max-Age=28800\b/);
      maxMs = 7_200_000;
      expect(rawCookie(await signIn(app), 'crr_session')).toMatch(/Max-Age=7200\b/);
    });
  });

  describe('POST /auth/sign-in', () => {
    it('signs the person in, sets the session cookie and tells the UI who they are', async () => {
      const res = await signIn(appFor());
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        user: { username: 'alice@acme.com', email: 'alice@acme.com', name: 'Alice' },
        role: 'viewer',
        mustChangePassword: false,
      });
      expect((res.body as Me).csrfToken).toBeTruthy();
      expect(res.headers['cache-control']).toBe('no-store');
      const cookie = rawCookie(res, 'crr_session');
      expect(cookie).toMatch(/HttpOnly/);
      expect(cookie).toMatch(/SameSite=Lax/);
      expect(cookie).toMatch(/Path=\//);
      expect(cookie).not.toMatch(/Secure/);
    });

    it('never puts the password or its hash in the response', async () => {
      const res = await signIn(appFor());
      expect(JSON.stringify(res.body) + JSON.stringify(res.headers)).not.toMatch(
        /passwordHash|scrypt\$|long enough password/,
      );
    });

    it('answers a wrong password, an unknown name and a disabled account the same way', async () => {
      await db.collection('users').updateOne({}, { $set: { enabled: false } });
      await db.collection('users').insertOne({
        schemaVersion: 1,
        username: 'bob@acme.com',
        role: 'viewer',
        enabled: true,
        passwordHash: await hasher.hash(PASSWORD),
        mustChangePassword: false,
        createdBy: 'admin',
        createdAt: new Date(),
      });
      const app = appFor();
      const bodies = [
        await signIn(app, 'bob@acme.com', 'not the password 1'),
        await signIn(app, 'nobody@acme.com'),
        await signIn(app, 'alice@acme.com'),
      ];
      for (const res of bodies) expect(res.status).toBe(401);
      expect(
        new Set(bodies.map((r) => JSON.stringify({ ...(r.body as Failure).error, requestId: 0 })))
          .size,
      ).toBe(1);
      expect(bodies[0]?.body).toMatchObject({ error: { code: 'INVALID_CREDENTIALS' } });
      for (const res of bodies) expect(cookieOf(res, 'crr_session')).toBeUndefined();
    });

    it('throttles after ten failures with Retry-After, even for the right password', async () => {
      const app = appFor();
      for (let i = 0; i < ATTEMPT_LIMITS.username; i += 1)
        expect((await signIn(app, 'alice@acme.com', 'wrong password 123')).status).toBe(401);
      const res = await signIn(app);
      expect(res.status).toBe(429);
      expect(res.body).toMatchObject({ error: { code: 'TOO_MANY_ATTEMPTS' } });
      expect(res.headers['retry-after']).toBe('900');
      expect(cookieOf(res, 'crr_session')).toBeUndefined();
    });

    it.each([
      ['no body', undefined],
      ['no password', { username: 'alice@acme.com' }],
      ['an empty username', { username: '', password: 'x' }],
      ['a password that is not text', { username: 'alice@acme.com', password: 5 }],
      ['an unknown field', { username: 'alice@acme.com', password: PASSWORD, role: 'admin' }],
      ['an overlong password', { username: 'alice@acme.com', password: 'x'.repeat(1_025) }],
    ])('refuses %s with 400', async (_label, body) => {
      const res = await request(appFor()).post('/auth/sign-in').send(body);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    });

    it('refuses a request that a page on another site sent', async () => {
      const res = await signIn(appFor()).set('Origin', 'https://evil.example');
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: { code: 'CSRF_REJECTED' } });
      expect(cookieOf(res, 'crr_session')).toBeUndefined();
    });

    it("accepts the hub's own origin, and a client that sends none", async () => {
      expect((await signIn(appFor()).set('Origin', PLAIN)).status).toBe(200);
      expect((await signIn(appFor())).status).toBe(200);
    });

    it('is a POST only, and the old redirect routes are gone', async () => {
      const app = appFor();
      expect((await request(app).get('/auth/sign-in')).status).toBe(404);
      expect((await request(app).get('/auth/login')).status).toBe(404);
      expect((await request(app).get('/auth/callback')).status).toBe(404);
      expect((await request(app).post('/auth/logout')).status).toBe(404);
    });

    it('signs the default account in and says it must choose a password', async () => {
      await emptyDatabase(db);
      await users.ensureDefaultAdmin(hasher);
      const res = await signIn(appFor(), 'admin', 'admin');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        user: { username: 'admin' },
        role: 'admin',
        mustChangePassword: true,
      });
    });
  });

  describe('GET /api/v1/me', () => {
    it('tells the UI who they are, their role and the token to send with changes', async () => {
      const app = appFor();
      const { cookie, csrf } = await signedIn(app);
      const res = await request(app).get('/api/v1/me').set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        user: { username: 'alice@acme.com' },
        role: 'viewer',
        mustChangePassword: false,
        csrfToken: csrf,
      });
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('answers 401 UNAUTHENTICATED without a session, and for one that was made up', async () => {
      const app = appFor();
      for (const cookie of [undefined, 'crr_session=' + 'a'.repeat(43), 'crr_session=nonsense']) {
        const req = request(app).get('/api/v1/me');
        const res = await (cookie === undefined ? req : req.set('Cookie', cookie));
        expect(res.status).toBe(401);
        expect(res.body).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
      }
    });

    it('does not trust a session id when the cookie appears twice', async () => {
      const app = appFor();
      const { cookie } = await signedIn(app);
      const res = await request(app).get('/api/v1/me').set('Cookie', `${cookie}; ${cookie}`);
      expect(res.status).toBe(401);
    });

    it('is not an admin-token route: a bearer token does not make a session', async () => {
      const app = createTestApp({ config: { adminToken: 'x'.repeat(40) } });
      const res = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${'x'.repeat(40)}`);
      expect(res.status).toBe(401);
    });

    it('stops working when the account is disabled', async () => {
      const app = appFor();
      const { cookie } = await signedIn(app);
      await db.collection('users').updateOne({}, { $set: { enabled: false } });
      expect((await request(app).get('/api/v1/me').set('Cookie', cookie)).status).toBe(401);
    });
  });

  describe('the first sign-in of the default account', () => {
    it('can do nothing but choose a password, and after that everything its role allows', async () => {
      await emptyDatabase(db);
      await users.ensureDefaultAdmin(hasher);
      const app = appFor();
      const { cookie, csrf } = await signedIn(app, 'admin', 'admin');
      const change = { 'X-CSRF-Token': csrf, Origin: PLAIN };

      // Locked: the hub's routes answer PASSWORD_CHANGE_REQUIRED, but /me still works.
      const locked = await request(app).get('/api/v1/repos').set('Cookie', cookie);
      expect(locked.status).toBe(403);
      expect(locked.body).toMatchObject({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } });
      expect((await request(app).get('/api/v1/me').set('Cookie', cookie)).status).toBe(200);

      // The password is replaced; the old session ends and a new cookie is issued.
      const changed = await request(app)
        .post('/api/v1/me/password')
        .set('Cookie', cookie)
        .set(change)
        .send({ currentPassword: 'admin', newPassword: NEW });
      expect(changed.status).toBe(200);
      expect(changed.body).toMatchObject({
        mustChangePassword: false,
        user: { username: 'admin' },
      });
      const fresh = cookieOf(changed, 'crr_session') ?? '';
      expect(fresh).not.toBe('');
      expect(fresh).not.toBe(cookie);
      expect((changed.body as Me).csrfToken).not.toBe(csrf);
      expect((await request(app).get('/api/v1/me').set('Cookie', cookie)).status).toBe(401);

      // Unlocked.
      const open = await request(app).get('/api/v1/repos').set('Cookie', fresh);
      expect(open.status).toBe(200);

      // The default password no longer works, the new one does.
      expect((await signIn(app, 'admin', 'admin')).status).toBe(401);
      expect((await signIn(app, 'admin', NEW)).status).toBe(200);
      expect(((await signIn(app, 'admin', NEW)).body as Me).mustChangePassword).toBe(false);
    });
  });

  describe('POST /api/v1/me/password', () => {
    it("needs a session, the CSRF token and the hub's origin", async () => {
      const app = appFor();
      const body = { currentPassword: PASSWORD, newPassword: NEW };
      expect((await request(app).post('/api/v1/me/password').send(body)).status).toBe(401);
      const { cookie, csrf } = await signedIn(app);
      for (const headers of [
        {},
        { 'X-CSRF-Token': csrf },
        { Origin: PLAIN },
        { 'X-CSRF-Token': 'x', Origin: PLAIN },
        { 'X-CSRF-Token': csrf, Origin: 'https://evil.example' },
      ]) {
        const res = await request(app)
          .post('/api/v1/me/password')
          .set('Cookie', cookie)
          .set(headers)
          .send(body);
        expect(res.status, JSON.stringify(headers)).toBe(403);
        expect(res.body).toMatchObject({ error: { code: 'CSRF_REJECTED' } });
      }
      expect((await signIn(app)).status).toBe(200); // nothing changed
    });

    it('refuses a wrong current password with 403 and changes nothing', async () => {
      const app = appFor();
      const { cookie, csrf } = await signedIn(app);
      const res = await request(app)
        .post('/api/v1/me/password')
        .set('Cookie', cookie)
        .set({ 'X-CSRF-Token': csrf, Origin: PLAIN })
        .send({ currentPassword: 'not my password 12', newPassword: NEW });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: { code: 'CURRENT_PASSWORD_WRONG' } });
      expect((await request(app).get('/api/v1/me').set('Cookie', cookie)).status).toBe(200);
    });

    it('refuses a password that is too short, and says why', async () => {
      const app = appFor();
      const { cookie, csrf } = await signedIn(app);
      const res = await request(app)
        .post('/api/v1/me/password')
        .set('Cookie', cookie)
        .set({ 'X-CSRF-Token': csrf, Origin: PLAIN })
        .send({ currentPassword: PASSWORD, newPassword: 'short' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'PASSWORD_TOO_WEAK' } });
      expect((res.body as Failure).error.message).toMatch(/at least 12/);
    });

    it('refuses a body with other fields', async () => {
      const app = appFor();
      const { cookie, csrf } = await signedIn(app);
      const res = await request(app)
        .post('/api/v1/me/password')
        .set('Cookie', cookie)
        .set({ 'X-CSRF-Token': csrf, Origin: PLAIN })
        .send({ currentPassword: PASSWORD, newPassword: NEW, role: 'admin' });
      expect(res.status).toBe(400);
    });

    it('shows the retry delay once the limit is reached', async () => {
      const app = appFor();
      const { cookie, csrf } = await signedIn(app);
      const send = () =>
        request(app)
          .post('/api/v1/me/password')
          .set('Cookie', cookie)
          .set({ 'X-CSRF-Token': csrf, Origin: PLAIN })
          .send({ currentPassword: 'guess guess guess', newPassword: NEW });
      for (let i = 0; i < ATTEMPT_LIMITS.username; i += 1) expect((await send()).status).toBe(403);
      const res = await send();
      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBeDefined();
    });
  });

  describe('POST /auth/sign-out', () => {
    it('ends the session when the request proves it came from the hub', async () => {
      const app = appFor();
      const { cookie, csrf } = await signedIn(app);
      const res = await request(app)
        .post('/auth/sign-out')
        .set('Cookie', cookie)
        .set({ 'X-CSRF-Token': csrf, Origin: PLAIN });
      expect(res.status).toBe(204);
      expect(rawCookie(res, 'crr_session')).toMatch(/Max-Age=0/);
      expect((await request(app).get('/api/v1/me').set('Cookie', cookie)).status).toBe(401);
    });

    it('needs a session, and the CSRF token and origin', async () => {
      const app = appFor();
      expect((await request(app).post('/auth/sign-out')).status).toBe(401);
      const { cookie, csrf } = await signedIn(app);
      for (const headers of [{}, { 'X-CSRF-Token': csrf }, { Origin: PLAIN }]) {
        const res = await request(app).post('/auth/sign-out').set('Cookie', cookie).set(headers);
        expect(res.status).toBe(403);
      }
      expect((await request(app).get('/api/v1/me').set('Cookie', cookie)).status).toBe(200);
    });

    it('is allowed while a password change is still required', async () => {
      await emptyDatabase(db);
      await users.ensureDefaultAdmin(hasher);
      const app = appFor();
      const { cookie, csrf } = await signedIn(app, 'admin', 'admin');
      const res = await request(app)
        .post('/auth/sign-out')
        .set('Cookie', cookie)
        .set({ 'X-CSRF-Token': csrf, Origin: PLAIN });
      expect(res.status).toBe(204);
    });

    it('is a POST only: a link or an image cannot sign anyone out', async () => {
      const app = appFor();
      const { cookie } = await signedIn(app);
      expect((await request(app).get('/auth/sign-out').set('Cookie', cookie)).status).toBe(404);
      expect((await request(app).get('/api/v1/me').set('Cookie', cookie)).status).toBe(200);
    });
  });

  describe('over https', () => {
    it('names the cookie with __Host- and marks it Secure', async () => {
      const res = await signIn(appFor(SECURE, true));
      expect(rawCookie(res, '__Host-crr_session')).toMatch(/Secure/);
      expect(rawCookie(res, 'crr_session')).toBe('');
    });

    it('checks the Origin against the https public URL', async () => {
      const app = appFor(SECURE, true);
      expect((await signIn(app).set('Origin', PLAIN)).status).toBe(403);
      const res = await signIn(app).set('Origin', SECURE);
      expect(res.status).toBe(200);
      const cookie = cookieOf(res, '__Host-crr_session') ?? '';
      const csrf = (res.body as { csrfToken: string }).csrfToken;
      const out = await request(app)
        .post('/auth/sign-out')
        .set('Cookie', cookie)
        .set({ 'X-CSRF-Token': csrf, Origin: SECURE });
      expect(out.status).toBe(204);
    });
  });
});
