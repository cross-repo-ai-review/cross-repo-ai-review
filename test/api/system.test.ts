import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../src/auth/roles.js';
import type { AuthService } from '../../src/auth/service.js';
import type { SessionView } from '../../src/auth/sessions.js';
import { AppError } from '../../src/lib/errors.js';
import type { PollReport } from '../../src/maintenance/poller.js';
import { PollRunningError, type SystemService } from '../../src/system/service.js';
import type { SystemStatus } from '../../src/system/status.js';
import { createTestApp } from '../helpers/app.js';

const PUBLIC = 'http://localhost:3000';
const TOKEN = 'system-admin-token-0123456789-abcdef';
const CSRF = 'csrf-token-of-the-session-0123456789';

const status: SystemStatus = {
  checkedAt: '2026-11-11T12:00:00.000Z',
  overall: 'down',
  components: [
    {
      id: 'worker',
      name: 'Worker',
      status: 'down',
      summary: 'No worker is running',
      details: ['Scans and reviews stay queued until a worker starts.'],
    },
  ],
};
const report: PollReport = {
  checked: 4,
  upToDate: 2,
  queued: 2,
  inFlight: 0,
  dead: 0,
  corrected: 0,
  failed: [],
};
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

describe('system status API', () => {
  let sessions: Map<string, SessionView>;
  let calls: { method: string; args: unknown[] }[];
  let fail: Error | undefined;

  const auth: AuthService = {
    signIn: () => Promise.reject(new Error('unused')),
    changePassword: () => Promise.reject(new Error('unused')),
    session: (id) => Promise.resolve(id === undefined ? undefined : sessions.get(id)),
    logout: () => Promise.resolve(),
  };
  const system: SystemService = {
    status: () => {
      calls.push({ method: 'status', args: [] });
      return fail === undefined ? Promise.resolve(status) : Promise.reject(fail);
    },
    pollNow: (ctx) => {
      calls.push({ method: 'pollNow', args: [ctx] });
      return fail === undefined ? Promise.resolve(report) : Promise.reject(fail);
    },
  };
  const app = () =>
    createTestApp({ system, auth, config: { publicUrl: PUBLIC, adminToken: TOKEN } });
  const as = (id: string) => ({ Cookie: `crr_session=${id}` });
  const change = { 'X-CSRF-Token': CSRF, Origin: PUBLIC };
  const admin = { ...as('admin'), ...change };

  beforeEach(() => {
    calls = [];
    fail = undefined;
    sessions = new Map([
      ['viewer', session('viewer')],
      ['auditor', session('auditor')],
      ['admin', session('admin')],
      ['temp-admin', session('admin', { mustChangePassword: true })],
    ]);
  });

  const endpoints = [
    { method: 'get', path: '/api/v1/system/status', ok: 200 },
    { method: 'post', path: '/api/v1/system/poll', body: {}, ok: 200 },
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
      'is for admins only, a viewer and an auditor are refused: $method $path',
      async (e) => {
        for (const id of ['viewer', 'auditor']) {
          const res = await send(e, { ...as(id), ...change });
          expect(res.status, id).toBe(403);
          expect(res.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }
        expect(calls).toEqual([]);
      },
    );

    it.each(endpoints)('lets an admin and the admin token: $method $path', async (e) => {
      expect((await send(e, admin)).status).toBe(e.ok);
      expect((await send(e, { Authorization: `Bearer ${TOKEN}` })).status).toBe(e.ok);
    });

    it('checks the CSRF token and origin of an admin session to run the poll', async () => {
      for (const headers of [
        as('admin'),
        { ...as('admin'), 'X-CSRF-Token': CSRF },
        { ...as('admin'), Origin: PUBLIC },
      ]) {
        const res = await request(app()).post('/api/v1/system/poll').set(headers).send({});
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ error: { code: 'CSRF_REJECTED' } });
      }
      expect(calls).toEqual([]);
    });

    it.each(endpoints)(
      'is closed to an admin who must still choose a password: $method $path',
      async (e) => {
        const res = await send(e, { ...as('temp-admin'), ...change });
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } });
      },
    );
  });

  describe('GET /system/status', () => {
    it('answers with every part, its state and the facts behind it', async () => {
      const res = await request(app()).get('/api/v1/system/status').set(admin);
      expect(res.body).toEqual(status);
    });

    it('does not need the CSRF token, it only reads', async () => {
      expect((await request(app()).get('/api/v1/system/status').set(as('admin'))).status).toBe(200);
    });
  });

  describe('POST /system/poll', () => {
    it('runs the poll for the person, and answers with what it found', async () => {
      const res = await request(app())
        .post('/api/v1/system/poll')
        .set(admin)
        .send({ reason: 'worker was down' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(report);
      expect(calls[0]?.args[0]).toMatchObject({
        actor: 'user:alice@acme.com',
        reason: 'worker was down',
      });
    });

    it('needs no body', async () => {
      expect((await request(app()).post('/api/v1/system/poll').set(admin)).status).toBe(200);
    });

    it.each([
      ['an unknown field', { extra: 1 }],
      ['an empty reason', { reason: '' }],
      ['a reason that is not text', { reason: 5 }],
    ])('refuses %s with 400', async (_label, body) => {
      const res = await request(app()).post('/api/v1/system/poll').set(admin).send(body);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(calls).toEqual([]);
    });

    it('answers 409 POLL_RUNNING while one is running', async () => {
      fail = new PollRunningError();
      const res = await request(app()).post('/api/v1/system/poll').set(admin).send({});
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: 'POLL_RUNNING' } });
    });

    it('passes on any other refusal', async () => {
      fail = new AppError('GITHUB_API_UNAVAILABLE', 'The GitHub API is not available', 503);
      const res = await request(app()).post('/api/v1/system/poll').set(admin).send({});
      expect(res.status).toBe(503);
    });
  });
});
