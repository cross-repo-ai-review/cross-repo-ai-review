import request from 'supertest';
import { AppError } from '../../src/lib/errors.js';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../src/auth/roles.js';
import type { AuthService } from '../../src/auth/service.js';
import type { SessionView } from '../../src/auth/sessions.js';
import {
  LastAdminError,
  UserExistsError,
  UserNotFoundError,
  type UsersService,
  type UserView,
} from '../../src/users/service.js';
import { createTestApp } from '../helpers/app.js';

const PUBLIC = 'http://localhost:3000';
const TOKEN = 'users-admin-token-0123456789-abcdef-xyz';
const CSRF = 'csrf-token-of-the-session-0123456789';
const ID = '65f0000000000000000000a1';

const alice: UserView = {
  id: ID,
  username: 'alice@acme.com',
  email: 'alice@acme.com',
  name: 'Alice',
  role: 'auditor',
  enabled: true,
  mustChangePassword: true,
  tempPasswordExpiresAt: new Date('2026-11-13T10:00:00Z'),
  createdBy: 'user:root@acme.com',
  createdAt: new Date('2026-11-10T10:00:00Z'),
};
const session = (role: Role, over: Partial<SessionView> = {}): SessionView => ({
  sub: 'u-1',
  username: 'root@acme.com',
  email: 'root@acme.com',
  role,
  mustChangePassword: false,
  csrfToken: CSRF,
  createdAt: new Date('2026-11-01T10:00:00Z'),
  expiresAt: new Date('2026-11-01T18:00:00Z'),
  ...over,
});

describe('users API', () => {
  let sessions: Map<string, SessionView>;
  let calls: { method: string; args: unknown[] }[];
  let fail: Error | undefined;

  const auth: AuthService = {
    signIn: () => Promise.reject(new Error('unused')),
    changePassword: () => Promise.reject(new Error('unused')),
    session: (id) => Promise.resolve(id === undefined ? undefined : sessions.get(id)),
    logout: () => Promise.resolve(),
  };
  const record =
    <T>(method: string, result: T) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return fail === undefined ? Promise.resolve(result) : Promise.reject(fail);
    };
  const service: UsersService = {
    list: record('list', { items: [alice], nextCursor: 'opaque-next', total: 7 }),
    get: record('get', alice),
    add: record('add', alice),
    update: record('update', { ...alice, role: 'viewer' }),
    resetPassword: record('resetPassword', alice),
    delete: record('delete', undefined),
  };
  const app = () =>
    createTestApp({
      usersService: service,
      auth,
      config: { publicUrl: PUBLIC, adminToken: TOKEN },
    });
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
      ['temp', session('admin', { mustChangePassword: true })],
    ]);
  });

  const endpoints = [
    { method: 'get', path: '/api/v1/users', ok: 200 },
    { method: 'get', path: `/api/v1/users/${ID}`, ok: 200 },
    {
      method: 'post',
      path: '/api/v1/users',
      body: { email: 'alice@acme.com', role: 'auditor' },
      ok: 201,
    },
    { method: 'patch', path: `/api/v1/users/${ID}`, body: { role: 'viewer' }, ok: 200 },
    { method: 'post', path: `/api/v1/users/${ID}/reset-password`, body: {}, ok: 200 },
    { method: 'delete', path: `/api/v1/users/${ID}`, ok: 204 },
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

    it.each(endpoints)('refuses a viewer and an auditor: $method $path', async (e) => {
      for (const id of ['viewer', 'auditor'])
        expect((await send(e, { ...as(id), ...change })).status, id).toBe(403);
      expect(calls).toEqual([]);
    });

    it.each(endpoints)('lets an admin: $method $path', async (e) => {
      expect((await send(e, admin)).status).toBe(e.ok);
    });

    it.each(endpoints)('lets the admin token, with no CSRF token: $method $path', async (e) => {
      expect((await send(e, { Authorization: `Bearer ${TOKEN}` })).status).toBe(e.ok);
    });

    it.each(endpoints.filter((e) => e.method !== 'get'))(
      'checks the CSRF token and origin for $method $path',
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
        const res = await send(e, { ...as('temp'), ...change });
        expect(res.body).toMatchObject({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } });
        expect(calls).toEqual([]);
      },
    );
  });

  describe('reading', () => {
    it('lists by username, ascending, 50 at a time, unless asked otherwise', async () => {
      await request(app()).get('/api/v1/users').set(admin);
      expect(calls[0]?.args[0]).toEqual({ limit: 50, sort: 'username', order: 'asc' });
    });

    it('passes the search, sort, order and cursor on', async () => {
      await request(app())
        .get('/api/v1/users?q=%20Ali%20&sort=lastSignInAt&order=desc&limit=20&cursor=abc')
        .set(admin);
      expect(calls[0]?.args[0]).toEqual({
        limit: 20,
        cursor: 'abc',
        q: 'Ali',
        sort: 'lastSignInAt',
        order: 'desc',
      });
    });

    it.each([
      ['sort=passwordHash'],
      ['sort=email'],
      ['order=up'],
      ['q='],
      [`q=${'x'.repeat(101)}`],
    ])('refuses %s with 400', async (query) => {
      const res = await request(app()).get(`/api/v1/users?${query}`).set(admin);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(calls).toEqual([]);
    });

    it('lists people with ISO dates, a cursor, and no password or hash', async () => {
      const res = await request(app()).get('/api/v1/users?limit=5').set(admin);
      expect(res.body).toEqual({
        items: [
          {
            id: ID,
            username: 'alice@acme.com',
            email: 'alice@acme.com',
            name: 'Alice',
            role: 'auditor',
            enabled: true,
            mustChangePassword: true,
            tempPasswordExpiresAt: '2026-11-13T10:00:00.000Z',
            createdBy: 'user:root@acme.com',
            createdAt: '2026-11-10T10:00:00.000Z',
          },
        ],
        nextCursor: 'opaque-next',
        total: 7,
      });
      expect(calls[0]?.args[0]).toMatchObject({ limit: 5 });
    });

    it('refuses an id that is not one', async () => {
      const res = await request(app()).get('/api/v1/users/not-an-id').set(admin);
      expect(res.status).toBe(400);
    });

    it('answers 404 USER_NOT_FOUND for a missing person', async () => {
      fail = new UserNotFoundError();
      const res = await request(app()).get(`/api/v1/users/${ID}`).set(admin);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'USER_NOT_FOUND' } });
    });
  });

  describe('adding', () => {
    it('answers 201 with a Location and passes the person and who asked on', async () => {
      const res = await request(app())
        .post('/api/v1/users')
        .set(admin)
        .send({ email: 'alice@acme.com', role: 'auditor', name: 'Alice', reason: 'new hire' });
      expect(res.status).toBe(201);
      expect(res.headers['location']).toBe(`/api/v1/users/${ID}`);
      expect(calls[0]?.args[0]).toEqual({
        email: 'alice@acme.com',
        role: 'auditor',
        name: 'Alice',
      });
      expect(calls[0]?.args[1]).toMatchObject({ actor: 'user:root@acme.com', reason: 'new hire' });
    });

    it.each([
      ['no email', { role: 'viewer' }],
      ['an email that is not one', { email: 'alice', role: 'viewer' }],
      ['an email with a line break', { email: 'a@b.c\r\nBcc: x@y.z', role: 'viewer' }],
      ['no role', { email: 'alice@acme.com' }],
      ['an unknown role', { email: 'alice@acme.com', role: 'owner' }],
      ['a name with a line break', { email: 'alice@acme.com', role: 'viewer', name: 'A\nB' }],
      [
        'a password (never accepted)',
        { email: 'alice@acme.com', role: 'viewer', password: 'x'.repeat(12) },
      ],
      ['an unknown field', { email: 'alice@acme.com', role: 'viewer', enabled: false }],
    ])('refuses %s with 400', async (_label, payload) => {
      const res = await request(app()).post('/api/v1/users').set(admin).send(payload);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(calls).toEqual([]);
    });

    it.each([
      [new UserExistsError(), 409, 'USER_EXISTS'],
      [
        Object.assign(new Error('x'), { code: 'EMAIL_NOT_CONFIGURED', status: 409 }),
        500,
        'INTERNAL_ERROR',
      ],
    ])('maps %s', async (error, status, code) => {
      fail = error;
      const res = await request(app())
        .post('/api/v1/users')
        .set(admin)
        .send({ email: 'a@b.co', role: 'viewer' });
      expect(res.status).toBe(status);
      expect(res.body).toMatchObject({ error: { code } });
    });

    it('never puts a password in the response', async () => {
      const res = await request(app())
        .post('/api/v1/users')
        .set(admin)
        .send({ email: 'alice@acme.com', role: 'viewer' });
      expect(JSON.stringify(res.body)).not.toMatch(
        /"password"|passwordHash|scrypt|temporaryPassword/i,
      );
    });
  });

  describe('changing', () => {
    it('passes role and enabled on, and nothing else', async () => {
      const res = await request(app())
        .patch(`/api/v1/users/${ID}`)
        .set(admin)
        .send({ role: 'viewer', enabled: false });
      expect(res.status).toBe(200);
      expect(calls[0]?.args.slice(0, 2)).toEqual([ID, { role: 'viewer', enabled: false }]);
    });

    it.each([
      ['nothing to change', {}],
      ['only a reason', { reason: 'x' }],
      ['an unknown role', { role: 'owner' }],
      ['an enabled that is not a boolean', { enabled: 'no' }],
      ['another field', { role: 'viewer', email: 'x@y.z' }],
    ])('refuses %s with 400', async (_label, payload) => {
      const res = await request(app()).patch(`/api/v1/users/${ID}`).set(admin).send(payload);
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });

    it('answers 409 LAST_ADMIN', async () => {
      fail = new LastAdminError();
      const res = await request(app())
        .patch(`/api/v1/users/${ID}`)
        .set(admin)
        .send({ enabled: false });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: 'LAST_ADMIN' } });
    });
  });

  describe('deleting', () => {
    it('deletes with 204 and no body, passing the id and who asked', async () => {
      const res = await request(app())
        .delete(`/api/v1/users/${ID}?reason=left%20the%20team`)
        .set(admin);
      expect(res.status).toBe(204);
      expect(res.text).toBe('');
      expect(calls[0]?.args[0]).toBe(ID);
      expect(calls[0]?.args[1]).toMatchObject({ reason: 'left the team' });
    });

    it('needs the CSRF token and origin of a session', async () => {
      for (const headers of [
        as('admin'),
        { ...as('admin'), 'X-CSRF-Token': CSRF },
        { ...as('admin'), Origin: PUBLIC },
      ]) {
        const res = await request(app()).delete(`/api/v1/users/${ID}`).set(headers);
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ error: { code: 'CSRF_REJECTED' } });
      }
      expect(calls).toEqual([]);
    });

    it.each([
      ['an id that is not one', '/api/v1/users/not-an-id'],
      ['a reason that is empty', `/api/v1/users/${ID}?reason=`],
    ])('refuses %s with 400', async (_label, path) => {
      const res = await request(app()).delete(path).set(admin);
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });

    it.each([
      ['USER_NOT_FOUND', 404],
      ['LAST_ADMIN', 409],
      ['CANNOT_CHANGE_OWN_ACCOUNT', 409],
    ])('passes on %s from the service as %s', async (code, status) => {
      fail = new AppError(code, 'refused', status);
      const res = await request(app()).delete(`/api/v1/users/${ID}`).set(admin);
      expect(res.status).toBe(status);
      expect(res.body).toMatchObject({ error: { code } });
    });
  });

  describe('sending a new temporary password', () => {
    it('accepts no body and a reason', async () => {
      expect(
        (await request(app()).post(`/api/v1/users/${ID}/reset-password`).set(admin)).status,
      ).toBe(200);
      const res = await request(app())
        .post(`/api/v1/users/${ID}/reset-password`)
        .set(admin)
        .send({ reason: 'lost it' });
      expect(res.status).toBe(200);
      expect(calls[1]?.args[1]).toMatchObject({ reason: 'lost it' });
    });

    it('refuses other fields, such as a password to set', async () => {
      const res = await request(app())
        .post(`/api/v1/users/${ID}/reset-password`)
        .set(admin)
        .send({ password: 'chosen-by-the-admin-1' });
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });
  });
});
