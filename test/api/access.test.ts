import type { Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../src/auth/roles.js';
import type { AuthService } from '../../src/auth/service.js';
import type { SessionView } from '../../src/auth/sessions.js';
import type { AdminService } from '../../src/services/admin.js';
import type { HubService } from '../../src/services/hub.js';
import { createTestApp } from '../helpers/app.js';

const PUBLIC = 'http://localhost:3000';
const TOKEN = 'static-admin-token-0123456789-abcdef';
const CSRF = 'csrf-token-of-the-session-0123456789';
const page = { items: [], nextCursor: null, total: 0 };

const session = (role: Role, over: Partial<SessionView> = {}): SessionView => ({
  sub: 'u-1',
  username: 'alice@acme.com',
  email: 'alice@acme.com',
  role,
  mustChangePassword: false,
  csrfToken: CSRF,
  createdAt: new Date('2026-11-01T10:00:00Z'),
  expiresAt: new Date('2026-11-01T18:00:00Z'),
  ...over,
});

describe('who may call the admin routes', () => {
  let sessions: Map<string, SessionView>;
  let calls: { method: string; actor?: string; args: unknown[] }[];

  const auth: AuthService = {
    signIn: () => Promise.reject(new Error('unused')),
    changePassword: () => Promise.reject(new Error('unused')),
    session: (id) => Promise.resolve(id === undefined ? undefined : sessions.get(id)),
    logout: () => Promise.resolve(),
  };
  const hub: HubService = {
    deletionPreview: () => Promise.reject(new Error('unused')),
    getRecommendedPrompt: () => Promise.resolve({ repoId: 'host', state: 'already-set' } as never),
    listRepos: () => Promise.resolve(page),
    getRepo: () => Promise.resolve({ repoId: 'host' } as never),
    listVersions: () => Promise.resolve(page),
    listReviews: () => Promise.resolve(page),
    getReview: () => Promise.reject(new Error('unused')),
    listProblems: () => Promise.reject(new Error('unused')),
    listContracts: () => Promise.resolve(page),
    listScans: () => Promise.resolve(page),
    listAudit: () => Promise.resolve(page),
    suggestRepos: () => Promise.resolve(page),
  };
  const record =
    (method: string, result: unknown) =>
    (...args: unknown[]) => {
      const ctx = args.find(
        (a): a is { actor: string } => typeof a === 'object' && a !== null && 'actor' in a,
      );
      calls.push({ method, ...(ctx !== undefined && { actor: ctx.actor }), args });
      return Promise.resolve(result);
    };
  const admin: AdminService = {
    deleteRepo: () => Promise.reject(new Error('unused')),

    restoreRepo: () => Promise.reject(new Error('unused')),

    purgeRepo: () => Promise.reject(new Error('unused')),
    rerunReview: () => Promise.reject(new Error('unused')),
    checkReviewPrompt: record('checkReviewPrompt', {
      repoId: 'host',
      url: 'https://example.com/p.md',
      state: 'unreadable',
    }) as AdminService['checkReviewPrompt'],
    createRepo: record('createRepo', { repoId: 'host' }) as AdminService['createRepo'],
    updateRepo: record('updateRepo', { repoId: 'host' }) as AdminService['updateRepo'],
    enqueueScan: record('enqueueScan', { accepted: true, scan: {} }) as AdminService['enqueueScan'],
  };
  const app = (over: { adminToken?: string; signIn?: boolean } = {}) =>
    createTestApp({
      hub,
      admin,
      ...(over.signIn === false ? {} : { auth }),
      config: {
        publicUrl: PUBLIC,
        ...('adminToken' in over ? { adminToken: over.adminToken } : { adminToken: TOKEN }),
      },
    });

  const as = (id: string) => ({ Cookie: `crr_session=${id}` });
  /** Sends one of the changes with the given headers. */
  const send = (a: Express, w: (typeof writes)[number], headers: Record<string, string>) =>
    request(a)[w.method](w.path).set(headers).send(w.body);
  const change = { 'X-CSRF-Token': CSRF, Origin: PUBLIC };
  const create = {
    repoId: 'host',
    gitUrl: 'https://github.com/acme/host.git',
    trackedBranch: 'main',
  };

  beforeEach(() => {
    calls = [];
    sessions = new Map([
      ['viewer-session', session('viewer')],
      ['auditor-session', session('auditor')],
      ['admin-session', session('admin')],
    ]);
  });

  const reads = [
    '/api/v1/repos',
    '/api/v1/repos/host',
    '/api/v1/repos/host/recommended-review-prompt',
    '/api/v1/repos/host/versions',
    '/api/v1/scans',
    '/api/v1/suggestions/repos',
  ];
  const writes = [
    { method: 'post', path: '/api/v1/repos', body: create, ok: 201 },
    { method: 'patch', path: '/api/v1/repos/host', body: { enabled: false }, ok: 200 },
    { method: 'post', path: '/api/v1/repos/host/scans', body: {}, ok: 202 },
    {
      method: 'post',
      path: '/api/v1/repos/host/review-prompt/check',
      body: { url: 'https://example.com/p.md' },
      ok: 200,
    },
  ] as const;

  describe('reading', () => {
    it.each(['viewer', 'auditor', 'admin'])('lets a signed-in %s read', async (role) => {
      for (const path of reads)
        expect(
          (
            await request(app())
              .get(path)
              .set(as(`${role}-session`))
          ).status,
          path,
        ).toBe(200);
    });

    it('needs no CSRF token to read', async () => {
      expect((await request(app()).get('/api/v1/repos').set(as('viewer-session'))).status).toBe(
        200,
      );
    });
  });

  describe('the audit log', () => {
    it('is for admins and auditors, not viewers', async () => {
      const a = app();
      expect((await request(a).get('/api/v1/audit').set(as('admin-session'))).status).toBe(200);
      expect((await request(a).get('/api/v1/audit').set(as('auditor-session'))).status).toBe(200);
      const viewer = await request(a).get('/api/v1/audit').set(as('viewer-session'));
      expect(viewer.status).toBe(403);
      expect(viewer.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
    });
  });

  describe('changing', () => {
    it.each(writes)(
      'lets an admin $method $path with the CSRF token and the hub origin',
      async (w) => {
        const res = await send(app(), w, { ...as('admin-session'), ...change });
        expect(res.status).toBe(w.ok);
        expect(calls).toHaveLength(1);
      },
    );

    it.each(['viewer', 'auditor'])(
      'refuses a %s every change, even with the right CSRF token',
      async (role) => {
        for (const w of writes) {
          const res = await send(app(), w, { ...as(`${role}-session`), ...change });
          expect(res.status, w.path).toBe(403);
          expect(res.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }
        expect(calls).toEqual([]);
      },
    );

    it('checks the role before the CSRF token, so a viewer is told what they may not do', async () => {
      const res = await request(app()).post('/api/v1/repos').set(as('viewer-session')).send(create);
      expect(res.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
    });

    it.each([
      ['no CSRF token', { Origin: PUBLIC }],
      ['a wrong CSRF token', { 'X-CSRF-Token': 'wrong', Origin: PUBLIC }],
      ['no Origin', { 'X-CSRF-Token': CSRF }],
      ['another Origin', { 'X-CSRF-Token': CSRF, Origin: 'https://evil.example' }],
      ['a null Origin', { 'X-CSRF-Token': CSRF, Origin: 'null' }],
      ['nothing', {}],
    ])('refuses an admin session that sends %s', async (_name, headers) => {
      for (const w of writes) {
        const res = await send(app(), w, { ...as('admin-session'), ...headers });
        expect(res.status, w.path).toBe(403);
        expect(res.body).toMatchObject({ error: { code: 'CSRF_REJECTED' } });
      }
      expect(calls).toEqual([]);
    });
  });

  describe('the admin token', () => {
    const bearer = { Authorization: `Bearer ${TOKEN}` };

    it('reads, reads the audit log and changes, with no CSRF token, as the admin role', async () => {
      const a = app();
      for (const path of [...reads, '/api/v1/audit'])
        expect((await request(a).get(path).set(bearer)).status, path).toBe(200);
      for (const w of writes) expect((await send(a, w, bearer)).status, w.path).toBe(w.ok);
    });

    it('is recorded as admin-token, and a person as themselves', async () => {
      const a = app();
      await request(a).post('/api/v1/repos').set(bearer).send(create);
      await request(a).post('/api/v1/repos').set(as('admin-session')).set(change).send(create);
      // The default account has a username and no email address.
      sessions.set('default', session('admin', { sub: 'u-9', username: 'admin' }));
      delete (sessions.get('default') as { email?: string }).email;
      await request(a).post('/api/v1/repos').set(as('default')).set(change).send(create);
      expect(calls.map((c) => c.actor)).toEqual([
        'admin-token',
        'user:alice@acme.com',
        'user:admin',
      ]);
    });

    it('wins over a session cookie sent with it', async () => {
      const res = await request(app())
        .post('/api/v1/repos')
        .set(bearer)
        .set(as('viewer-session'))
        .send(create);
      expect(res.status).toBe(201);
      expect(calls[0]?.actor).toBe('admin-token');
    });

    it('is refused outright when wrong, and does not fall back to a valid cookie', async () => {
      const res = await request(app())
        .get('/api/v1/repos')
        .set('Authorization', 'Bearer wrong')
        .set(as('admin-session'));
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.body).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    });

    it('is refused when sent to a hub that has none', async () => {
      const res = await request(app({ adminToken: undefined as never }))
        .get('/api/v1/repos')
        .set(bearer);
      expect(res.status).toBe(401);
    });
  });

  describe('without credentials', () => {
    it.each([
      ['no cookie', undefined],
      ['a session nobody holds', 'crr_session=unknown'],
      ['a cookie of another name', 'other=admin-session'],
      ['the right cookie twice', 'crr_session=admin-session; crr_session=admin-session'],
    ])('says unauthorized for %s', async (_name, cookie) => {
      for (const path of [...reads, '/api/v1/audit']) {
        const req = request(app()).get(path);
        const res = await (cookie === undefined ? req : req.set('Cookie', cookie));
        expect(res.status, path).toBe(401);
        expect(res.headers['www-authenticate']).toBe('Bearer');
      }
      for (const w of writes) {
        const res = await request(app())[w.method](w.path).send(w.body);
        expect(res.status, w.path).toBe(401);
      }
      expect(calls).toEqual([]);
    });

    it('stays shut, with 401, when there is no token and no session is known', async () => {
      const shut = app({ adminToken: undefined as never, signIn: false });
      expect((await request(shut).get('/api/v1/repos')).status).toBe(401);
      expect(
        (await request(shut).get('/api/v1/repos').set('Authorization', `Bearer ${TOKEN}`)).status,
      ).toBe(401);
      expect((await request(shut).get('/api/v1/repos').set(as('admin-session'))).status).toBe(401);
    });

    it('ignores a session cookie nobody can resolve, but the token still works', async () => {
      const tokenOnly = app({ signIn: false });
      expect((await request(tokenOnly).get('/api/v1/repos').set(as('admin-session'))).status).toBe(
        401,
      );
      expect(
        (await request(tokenOnly).get('/api/v1/repos').set('Authorization', `Bearer ${TOKEN}`))
          .status,
      ).toBe(200);
    });
  });

  describe('a person who must still choose a password', () => {
    beforeEach(() => {
      sessions.set('temp-session', session('admin', { mustChangePassword: true }));
    });

    it.each(['/api/v1/repos', '/api/v1/repos/host', '/api/v1/audit'])(
      'cannot read %s',
      async (path) => {
        const res = await request(app()).get(path).set(as('temp-session'));
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } });
      },
    );

    it.each(writes)('cannot $method $path', async (w) => {
      const res = await send(app(), w, { ...as('temp-session'), ...change });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } });
      expect(calls).toEqual([]);
    });

    it('is told before the role and the CSRF token are checked', async () => {
      sessions.set('temp-viewer', session('viewer', { mustChangePassword: true }));
      const res = await request(app()).post('/api/v1/repos').set(as('temp-viewer')).send(create);
      expect(res.body).toMatchObject({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } });
    });

    it('can use the admin token, which is not a person and has no password to change', async () => {
      const token = { Authorization: `Bearer ${TOKEN}` };
      expect((await request(app()).get('/api/v1/repos').set(token)).status).toBe(200);
    });
  });

  describe('over https', () => {
    it('reads the __Host- cookie and not the plain one', async () => {
      const secure = createTestApp({
        hub,
        admin,
        auth,
        config: {
          publicUrl: 'https://hub.example.com',
          adminToken: TOKEN,
          session: { idleMs: 1, maxMs: 1, cookieSecure: true },
        },
      });
      expect(
        (
          await request(secure)
            .get('/api/v1/repos')
            .set('Cookie', '__Host-crr_session=admin-session')
        ).status,
      ).toBe(200);
      expect(
        (await request(secure).get('/api/v1/repos').set('Cookie', 'crr_session=admin-session'))
          .status,
      ).toBe(401);
      const refused = await request(secure)
        .post('/api/v1/repos')
        .set('Cookie', '__Host-crr_session=admin-session')
        .set({ 'X-CSRF-Token': CSRF, Origin: PUBLIC })
        .send(create);
      expect(refused.body).toMatchObject({ error: { code: 'CSRF_REJECTED' } });
    });
  });

  describe('throttling', () => {
    it('counts wrong tokens, not requests that carry none, and not refusals by role', async () => {
      const a = app();
      for (let i = 0; i < 30; i += 1)
        expect((await request(a).get('/api/v1/repos')).status).toBe(401);
      for (let i = 0; i < 30; i += 1)
        expect(
          (await request(a).post('/api/v1/repos').set(as('viewer-session')).send(create)).status,
        ).toBe(403);
      for (let i = 0; i < 19; i += 1)
        expect(
          (await request(a).get('/api/v1/repos').set('Authorization', 'Bearer wrong')).status,
        ).toBe(401);
      // The twentieth wrong token is still answered; the next caller is throttled.
      expect(
        (await request(a).get('/api/v1/repos').set('Authorization', 'Bearer wrong')).status,
      ).toBe(401);
      expect(
        (await request(a).get('/api/v1/repos').set('Authorization', 'Bearer wrong')).status,
      ).toBe(429);
    });

    it('never counts right tokens or sessions', async () => {
      const a = app();
      for (let i = 0; i < 40; i += 1) {
        expect(
          (await request(a).get('/api/v1/repos').set('Authorization', `Bearer ${TOKEN}`)).status,
        ).toBe(200);
        expect((await request(a).get('/api/v1/repos').set(as('viewer-session'))).status).toBe(200);
      }
    });
  });
});
