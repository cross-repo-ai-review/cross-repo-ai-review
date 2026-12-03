import type { Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../src/auth/roles.js';
import type { AuthService } from '../../src/auth/service.js';
import type { SessionView } from '../../src/auth/sessions.js';
import type { ProviderAdminService } from '../../src/services/provider-admin.js';
import type { ProviderView } from '../../src/services/provider-views.js';
import { createTestApp } from '../helpers/app.js';

const PUBLIC = 'http://localhost:3000';
const TOKEN = 'providers-admin-token-0123456789-abcdef';
const CSRF = 'csrf-token-of-the-session-0123456789';
const KEY = 'sk-ant-never-in-a-response';

const view: ProviderView = {
  name: 'claude',
  type: 'anthropic',
  model: 'claude-test',
  baseUrl: null,
  apiVersion: null,
  command: null,
  contextWindow: 200_000,
  maxOutputTokens: 4_096,
  supportsJsonOutput: false,
  temperature: 0,
  timeoutMs: 120_000,
  maxConcurrency: 1,
  dataLocation: 'external',
  acknowledgedBy: 'user:alice@acme.com',
  acknowledgedAt: '2026-11-06T10:00:00.000Z',
  enabled: true,
  hasCredential: true,
  createdAt: '2026-11-06T10:00:00.000Z',
  updatedAt: '2026-11-06T10:00:00.000Z',
  updatedBy: 'user:alice@acme.com',
};
const body = {
  name: 'claude',
  type: 'anthropic',
  model: 'claude-test',
  contextWindow: 200_000,
  maxOutputTokens: 4_096,
  dataLocation: 'external',
  credential: KEY,
  acknowledgeExternal: true,
};
const session = (role: Role): SessionView => ({
  sub: 'u-1',
  username: 'alice@acme.com',
  email: 'alice@acme.com',
  role,
  mustChangePassword: false,
  csrfToken: CSRF,
  createdAt: new Date('2026-11-01T10:00:00Z'),
  expiresAt: new Date('2026-11-01T18:00:00Z'),
});

describe('provider API', () => {
  let calls: { method: string; args: unknown[] }[];
  let sessions: Map<string, SessionView>;

  const record =
    (method: string, result: unknown) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return Promise.resolve(result);
    };
  const service: ProviderAdminService = {
    list: record('list', {
      items: [view],
      nextCursor: null,
      total: 1,
    }) as ProviderAdminService['list'],
    get: record('get', view) as ProviderAdminService['get'],
    add: record('add', view) as ProviderAdminService['add'],
    setEnabled: record('setEnabled', view) as ProviderAdminService['setEnabled'],
    remove: record('remove', { name: 'claude' }) as ProviderAdminService['remove'],
    test: record('test', { ok: true, checks: [] }) as ProviderAdminService['test'],
    roles: record('roles', { reasoning: 'claude' }) as ProviderAdminService['roles'],
    setRoles: record('setRoles', { reasoning: 'claude' }) as ProviderAdminService['setRoles'],
  };
  const auth: AuthService = {
    signIn: () => Promise.reject(new Error('unused')),
    changePassword: () => Promise.reject(new Error('unused')),
    session: (id) => Promise.resolve(id === undefined ? undefined : sessions.get(id)),
    logout: () => Promise.resolve(),
  };
  const app = (over: { adminToken?: string; signIn?: boolean } = {}): Express =>
    createTestApp({
      providers: service,
      ...(over.signIn === false ? {} : { auth }),
      config: {
        publicUrl: PUBLIC,
        bodyLimit: '1mb',
        ...('adminToken' in over ? { adminToken: over.adminToken } : { adminToken: TOKEN }),
      },
    });
  const token = { Authorization: `Bearer ${TOKEN}` };
  const as = (role: string) => ({ Cookie: `crr_session=${role}-session` });
  const change = { 'X-CSRF-Token': CSRF, Origin: PUBLIC };

  beforeEach(() => {
    calls = [];
    sessions = new Map([
      ['viewer-session', session('viewer')],
      ['auditor-session', session('auditor')],
      ['admin-session', session('admin')],
    ]);
  });

  const reads = ['/api/v1/providers', '/api/v1/providers/claude', '/api/v1/provider-roles'];
  const writes = [
    { method: 'post', path: '/api/v1/providers', body, ok: 201 },
    { method: 'patch', path: '/api/v1/providers/claude', body: { enabled: false }, ok: 200 },
    { method: 'delete', path: '/api/v1/providers/claude', body: undefined, ok: 200 },
    { method: 'post', path: '/api/v1/providers/claude/test', body: undefined, ok: 200 },
    { method: 'put', path: '/api/v1/provider-roles', body: { reasoning: 'claude' }, ok: 200 },
  ] as const;
  const send = (a: Express, w: (typeof writes)[number], headers: Record<string, string>) =>
    request(a)[w.method](w.path).set(headers).send(w.body);

  describe('who may call it', () => {
    it.each([...reads])('needs credentials to read %s', async (path) => {
      expect((await request(app()).get(path)).status).toBe(401);
      expect((await request(app()).get(path).set('Authorization', 'Bearer wrong')).status).toBe(
        401,
      );
      expect(calls).toEqual([]);
    });

    it.each(writes)('needs credentials to $method $path', async (w) => {
      expect((await send(app(), w, {})).status).toBe(401);
      expect(calls).toEqual([]);
    });

    it('stays shut, with 401, while there is no token and nobody is signed in', async () => {
      const shut = app({ adminToken: undefined, signIn: false });
      expect((await request(shut).get('/api/v1/providers')).status).toBe(401);
      expect(calls).toEqual([]);
    });

    it.each(['viewer', 'auditor', 'admin'])('lets a signed-in %s read', async (role) => {
      for (const path of reads)
        expect((await request(app()).get(path).set(as(role))).status, path).toBe(200);
    });

    it.each(writes)(
      'lets an admin $method $path with the CSRF token and the hub origin',
      async (w) => {
        const res = await send(app(), w, { ...as('admin'), ...change });
        expect(res.status).toBe(w.ok);
        expect(calls).toHaveLength(1);
      },
    );

    it.each(['viewer', 'auditor'])(
      'refuses a %s every change, even with the right CSRF token',
      async (role) => {
        for (const w of writes) {
          const res = await send(app(), w, { ...as(role), ...change });
          expect(res.status, `${w.method} ${w.path}`).toBe(403);
          expect(res.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }
        expect(calls).toEqual([]);
      },
    );

    it('refuses an admin session’s change without the CSRF token or from another origin', async () => {
      for (const w of writes) {
        expect((await send(app(), w, as('admin'))).status, `${w.method} no csrf`).toBe(403);
        expect(
          (
            await send(app(), w, {
              ...as('admin'),
              'X-CSRF-Token': CSRF,
              Origin: 'https://evil.example',
            })
          ).status,
          `${w.method} bad origin`,
        ).toBe(403);
      }
      expect(calls).toEqual([]);
    });

    it('lets the admin token change things without CSRF', async () => {
      for (const w of writes) expect((await send(app(), w, token)).status).toBe(w.ok);
    });
  });

  describe('what it passes on', () => {
    it('adds a provider: the fields and the key go on, the reason goes to the audit context, and it answers 201 with where it is', async () => {
      const res = await request(app())
        .post('/api/v1/providers')
        .set(token)
        .send({ ...body, reason: 'for the pilot' });

      expect(res.status).toBe(201);
      expect(res.headers.location).toBe('/api/v1/providers/claude');
      expect(res.body).toEqual(view);
      const [input, ctx] = calls[0]?.args ?? [];
      expect(input).toEqual(body);
      expect(ctx).toMatchObject({ actor: 'admin-token', reason: 'for the pilot' });
    });

    it('never returns or echoes the key', async () => {
      const res = await request(app()).post('/api/v1/providers').set(token).send(body);
      expect(JSON.stringify(res.body)).not.toContain(KEY);
      expect(JSON.stringify(res.headers)).not.toContain(KEY);
      expect(JSON.stringify(res.body)).toContain('"hasCredential":true');
    });

    it('lists by name, ascending, 50 at a time, unless asked otherwise', async () => {
      await request(app()).get('/api/v1/providers').set(token);
      expect(calls[0]).toEqual({
        method: 'list',
        args: [{ limit: 50, sort: 'name', order: 'asc' }],
      });
    });

    it('passes the search, sort, order, page size and cursor on', async () => {
      await request(app())
        .get('/api/v1/providers?limit=5&cursor=abc&q=%20oll%20&sort=status&order=desc')
        .set(token);
      expect(calls[0]).toEqual({
        method: 'list',
        args: [{ limit: 5, cursor: 'abc', q: 'oll', sort: 'status', order: 'desc' }],
      });
    });

    it.each([
      ['sort=credential'],
      ['sort=baseUrl'],
      ['order=up'],
      ['q='],
      [`q=${'x'.repeat(101)}`],
    ])('refuses %s with 400', async (query) => {
      const res = await request(app()).get(`/api/v1/providers?${query}`).set(token);
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });

    it('switches a provider with the person as the actor', async () => {
      await request(app())
        .patch('/api/v1/providers/claude')
        .set({ ...as('admin'), ...change })
        .send({ enabled: false });
      expect(calls[0]?.args[0]).toBe('claude');
      expect(calls[0]?.args[1]).toBe(false);
      expect(calls[0]?.args[2]).toMatchObject({ actor: 'user:alice@acme.com' });
    });

    it('removes a provider, taking the reason from the query', async () => {
      await request(app()).delete('/api/v1/providers/claude?reason=retired').set(token);
      expect(calls[0]?.args[1]).toMatchObject({ reason: 'retired' });
    });

    it('replaces the roles whole: a role left out or null is cleared', async () => {
      await request(app())
        .put('/api/v1/provider-roles')
        .set(token)
        .send({ reasoning: 'claude', summary: null, reason: 'new setup' });
      expect(calls[0]?.args[0]).toEqual({ reasoning: 'claude' });
      expect(calls[0]?.args[1]).toMatchObject({ reason: 'new setup' });
    });

    it('shows a role nobody serves as null', async () => {
      const res = await request(app()).get('/api/v1/provider-roles').set(token);
      expect(res.body).toEqual({
        reasoning: 'claude',
        summary: null,
        extraction: null,
        fallback: null,
      });
    });
  });

  describe('refuses, and calls nothing, for', () => {
    it.each([
      ['an unknown field', { ...body, apiKey: 'x' }],
      ['a bad provider type', { ...body, type: 'openai' }],
      ['a bad data location', { ...body, dataLocation: 'cloud' }],
      ['a bad name', { ...body, name: 'Not Valid' }],
      ['a name that is too long', { ...body, name: `a${'b'.repeat(55)}` }],
      ['a base URL that is not a URL', { ...body, baseUrl: 'not a url' }],
      ['a zero context window', { ...body, contextWindow: 0 }],
      ['a missing model', { ...body, model: undefined }],
      ['an empty key', { ...body, credential: '' }],
    ])('adding %s', async (_name, bad) => {
      const res = await request(app()).post('/api/v1/providers').set(token).send(bad);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(JSON.stringify(res.body)).not.toContain(KEY);
      expect(calls).toEqual([]);
    });

    it('a change that sets nothing, more than `enabled`, or a bad provider name in the path', async () => {
      const a = app();
      expect((await request(a).patch('/api/v1/providers/claude').set(token).send({})).status).toBe(
        400,
      );
      expect(
        (
          await request(a)
            .patch('/api/v1/providers/claude')
            .set(token)
            .send({ enabled: true, model: 'x' })
        ).status,
      ).toBe(400);
      expect((await request(a).get('/api/v1/providers/Not%20Valid').set(token)).status).toBe(400);
      expect(
        (await request(a).put('/api/v1/provider-roles').set(token).send({ planner: 'claude' }))
          .status,
      ).toBe(400);
      expect(calls).toEqual([]);
    });
  });
});
