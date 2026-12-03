import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../src/auth/roles.js';
import type { AuthService } from '../../src/auth/service.js';
import type { SessionView } from '../../src/auth/sessions.js';
import {
  GitHubAppNotConfiguredError,
  type GitHubAppService,
  type GitHubAppTestResult,
  type GitHubAppView,
} from '../../src/github-app/service.js';
import { createTestApp } from '../helpers/app.js';

const PUBLIC = 'http://localhost:3000';
const TOKEN = 'github-app-admin-token-0123456789-abcdef';
const CSRF = 'csrf-token-of-the-session-0123456789';
const KEY = '-----BEGIN RSA PRIVATE KEY-----\nnever-in-a-response\n-----END RSA PRIVATE KEY-----';
const SECRET = 'webhook-secret-never-in-a-response-0123456789';

const saved: GitHubAppView = {
  appId: 4242,
  fingerprint: 'SHA256:abc',
  hasWebhookSecret: true,
  updatedAt: new Date('2026-11-10T10:00:00Z'),
  updatedBy: 'user:admin',
};
const body = { appId: 4242, privateKey: KEY, webhookSecret: SECRET };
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

describe('GitHub App settings API', () => {
  let sessions: Map<string, SessionView>;
  let calls: { method: string; args: unknown[] }[];
  let current: GitHubAppView | undefined;
  let testResult: GitHubAppTestResult;

  const auth: AuthService = {
    signIn: () => Promise.reject(new Error('unused')),
    changePassword: () => Promise.reject(new Error('unused')),
    session: (id) => Promise.resolve(id === undefined ? undefined : sessions.get(id)),
    logout: () => Promise.resolve(),
  };
  const githubApp: GitHubAppService = {
    settings: () => Promise.resolve(current),
    save: (input, ctx) => {
      calls.push({ method: 'save', args: [input, ctx] });
      return Promise.resolve(saved);
    },
    remove: (ctx) => {
      calls.push({ method: 'remove', args: [ctx] });
      return Promise.resolve(current !== undefined);
    },
    test: (gitUrl, ctx) => {
      calls.push({ method: 'test', args: [gitUrl, ctx] });
      if (current === undefined) return Promise.reject(new GitHubAppNotConfiguredError(409));
      return Promise.resolve(testResult);
    },
  };
  const app = () =>
    createTestApp({ githubApp, auth, config: { publicUrl: PUBLIC, adminToken: TOKEN } });
  const as = (id: string) => ({ Cookie: `crr_session=${id}` });
  const change = { 'X-CSRF-Token': CSRF, Origin: PUBLIC };
  const admin = { ...as('admin'), ...change };

  beforeEach(() => {
    calls = [];
    current = saved;
    testResult = {
      ok: true,
      app: { slug: 'crar', name: 'Cross-Repo AI Review' },
      installations: [{ account: 'acme', accountType: 'Organization', repositories: 'selected' }],
    };
    sessions = new Map([
      ['viewer', session('viewer')],
      ['auditor', session('auditor')],
      ['admin', session('admin')],
      ['temp-admin', session('admin', { mustChangePassword: true })],
    ]);
  });

  const endpoints = [
    { method: 'get', path: '/api/v1/settings/github-app', ok: 200 },
    { method: 'put', path: '/api/v1/settings/github-app', body, ok: 200 },
    { method: 'delete', path: '/api/v1/settings/github-app', ok: 204 },
    { method: 'post', path: '/api/v1/settings/github-app/test', body: {}, ok: 200 },
  ] as const;
  const send = (e: (typeof endpoints)[number], headers: Record<string, string>) => {
    const r = request(app())[e.method](e.path).set(headers);
    return 'body' in e ? r.send(e.body) : r;
  };

  describe('who may use it', () => {
    it.each(endpoints)('needs credentials for $method $path', async (e) => {
      expect((await send(e, {})).status).toBe(401);
      expect(calls).toEqual([]);
    });

    it.each(endpoints)(
      'is for admins only: a viewer and an auditor are refused $method $path',
      async (e) => {
        for (const id of ['viewer', 'auditor']) {
          const res = await send(e, { ...as(id), ...change });
          expect(res.status, id).toBe(403);
          expect(res.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }
        expect(calls).toEqual([]);
      },
    );

    it.each(endpoints)('lets an admin $method $path', async (e) => {
      expect((await send(e, admin)).status).toBe(e.ok);
    });

    it.each(endpoints)('lets the admin token $method $path, with no CSRF token', async (e) => {
      expect((await send(e, { Authorization: `Bearer ${TOKEN}` })).status).toBe(e.ok);
    });

    it.each(endpoints.filter((e) => e.method !== 'get'))(
      'checks the CSRF token and origin of an admin session for $method $path',
      async (e) => {
        for (const headers of [
          as('admin'),
          { ...as('admin'), 'X-CSRF-Token': CSRF },
          { ...as('admin'), Origin: PUBLIC },
        ]) {
          const res = await send(e, headers);
          expect(res.status).toBe(403);
          expect(res.body).toMatchObject({ error: { code: 'CSRF_REJECTED' } });
        }
        expect(calls).toEqual([]);
      },
    );

    it.each(endpoints)(
      'is closed to an admin who must still choose a password: $method $path',
      async (e) => {
        const res = await send(e, { ...as('temp-admin'), ...change });
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } });
        expect(calls).toEqual([]);
      },
    );
  });

  describe('GET', () => {
    it('shows the App id, the key fingerprint and whether a webhook secret is saved', async () => {
      const res = await request(app()).get('/api/v1/settings/github-app').set(admin);
      expect(res.body).toEqual({
        appId: 4242,
        fingerprint: 'SHA256:abc',
        hasWebhookSecret: true,
        updatedAt: '2026-11-10T10:00:00.000Z',
        updatedBy: 'user:admin',
      });
    });

    it('answers 404 GITHUB_APP_NOT_CONFIGURED when nothing is saved', async () => {
      current = undefined;
      const res = await request(app()).get('/api/v1/settings/github-app').set(admin);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'GITHUB_APP_NOT_CONFIGURED' } });
    });
  });

  describe('PUT', () => {
    it('passes the App on, with who asked and why', async () => {
      const res = await request(app())
        .put('/api/v1/settings/github-app')
        .set(admin)
        .send({ ...body, reason: 'new key' });
      expect(res.status).toBe(200);
      expect(calls[0]?.args[0]).toEqual(body);
      expect(calls[0]?.args[1]).toMatchObject({ actor: 'user:alice@acme.com', reason: 'new key' });
    });

    it('never puts the key or the secret in the response', async () => {
      const res = await request(app()).put('/api/v1/settings/github-app').set(admin).send(body);
      const text = JSON.stringify(res.body) + JSON.stringify(res.headers);
      expect(text).not.toContain('never-in-a-response');
      expect(text).not.toContain(SECRET);
    });

    it('keeps the webhook secret when none is given', async () => {
      const res = await request(app())
        .put('/api/v1/settings/github-app')
        .set(admin)
        .send({ appId: 4242, privateKey: KEY });
      expect(res.status).toBe(200);
      expect(calls[0]?.args[0]).toEqual({ appId: 4242, privateKey: KEY });
    });

    it.each([
      ['an unknown field', { ...body, extra: 1 }],
      ['no App id', { ...body, appId: undefined }],
      ['an App id of 0', { ...body, appId: 0 }],
      ['an App id that is text', { ...body, appId: '4242' }],
      ['an App id with decimals', { ...body, appId: 1.5 }],
      ['no key', { ...body, privateKey: undefined }],
      ['an empty key', { ...body, privateKey: '' }],
      ['an empty webhook secret', { ...body, webhookSecret: '' }],
    ])('refuses %s with 400', async (_label, payload) => {
      const res = await request(app()).put('/api/v1/settings/github-app').set(admin).send(payload);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(calls).toEqual([]);
    });
  });

  describe('DELETE', () => {
    it('removes the App with 204', async () => {
      const res = await request(app())
        .delete('/api/v1/settings/github-app?reason=retired')
        .set(admin);
      expect(res.status).toBe(204);
      expect(calls[0]?.args[0]).toMatchObject({ reason: 'retired' });
    });

    it('answers 404 when nothing was saved', async () => {
      current = undefined;
      const res = await request(app()).delete('/api/v1/settings/github-app').set(admin);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'GITHUB_APP_NOT_CONFIGURED' } });
    });
  });

  describe('POST /test', () => {
    it('answers who the App is and where it is installed', async () => {
      const res = await request(app()).post('/api/v1/settings/github-app/test').set(admin).send({});
      expect(res.body).toEqual(testResult);
      expect(calls[0]?.args[0]).toBeUndefined();
    });

    it('passes a repo URL on', async () => {
      await request(app())
        .post('/api/v1/settings/github-app/test')
        .set(admin)
        .send({ gitUrl: 'https://github.com/acme/host.git' });
      expect(calls[0]?.args[0]).toBe('https://github.com/acme/host.git');
    });

    it('answers 200 with the reason when GitHub refuses the App', async () => {
      testResult = {
        ok: false,
        error: { code: 'GITHUB_APP_AUTH_FAILED', message: 'GitHub refused the App: wrong key' },
      };
      const res = await request(app()).post('/api/v1/settings/github-app/test').set(admin).send({});
      expect(res.status).toBe(200);
      expect(res.body).toEqual(testResult);
    });

    it('answers 409 when no App is saved', async () => {
      current = undefined;
      const res = await request(app()).post('/api/v1/settings/github-app/test').set(admin).send({});
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: 'GITHUB_APP_NOT_CONFIGURED' } });
    });

    it.each([
      ['an unknown field', { repo: 'x' }],
      ['an empty URL', { gitUrl: '' }],
      ['a URL that is not text', { gitUrl: 5 }],
    ])('refuses %s with 400', async (_label, payload) => {
      const res = await request(app())
        .post('/api/v1/settings/github-app/test')
        .set(admin)
        .send(payload);
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });
  });
});
