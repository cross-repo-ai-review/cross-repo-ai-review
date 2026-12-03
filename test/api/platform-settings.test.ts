import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../src/auth/roles.js';
import type { AuthService } from '../../src/auth/service.js';
import type { SessionView } from '../../src/auth/sessions.js';
import type { AuditContext } from '../../src/audit/audited.js';
import { ValidationError } from '../../src/lib/errors.js';
import type { PlatformSettingsView, SettingsService } from '../../src/settings/service.js';
import { createTestApp } from '../helpers/app.js';

const PUBLIC = 'http://localhost:3000';
const TOKEN = 'settings-admin-token-0123456789-abcdef';
const CSRF = 'csrf-token-of-the-session-0123456789';

const view: PlatformSettingsView = {
  groups: [
    {
      id: 'scanning',
      label: 'Scanning',
      description: 'How the workers clone and read repos.',
      settings: [
        {
          key: 'scan.concurrency',
          label: 'Scans at Once per Worker',
          description: 'How many scans one worker runs at once.',
          kind: 'integer',
          min: 1,
          max: 32,
          default: 2,
          value: 4,
          source: 'custom',
          deploymentValue: 3,
          applies: 'restart',
        },
      ],
    },
  ],
  deployment: [{ env: 'PORT', label: 'Port', description: 'The port.', value: '3000', set: false }],
  updatedAt: new Date('2026-11-12T10:00:00.000Z'),
  updatedBy: 'user:admin@acme.com',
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

describe('platform settings API', () => {
  let sessions: Map<string, SessionView>;
  let calls: { method: string; args: unknown[] }[];
  let refuse: Error | undefined;

  const auth: AuthService = {
    signIn: () => Promise.reject(new Error('unused')),
    changePassword: () => Promise.reject(new Error('unused')),
    session: (id) => Promise.resolve(id === undefined ? undefined : sessions.get(id)),
    logout: () => Promise.resolve(),
  };
  const platformSettings: SettingsService = {
    view: () => {
      calls.push({ method: 'view', args: [] });
      return Promise.resolve(view);
    },
    update: (changes: Record<string, unknown>, ctx: AuditContext) => {
      calls.push({ method: 'update', args: [changes, ctx] });
      return refuse === undefined ? Promise.resolve(view) : Promise.reject(refuse);
    },
  };
  const app = () =>
    createTestApp({ platformSettings, auth, config: { publicUrl: PUBLIC, adminToken: TOKEN } });
  const as = (id: string) => ({ Cookie: `crr_session=${id}` });
  const change = { 'X-CSRF-Token': CSRF, Origin: PUBLIC };
  const admin = { ...as('admin'), ...change };
  const patch = (headers: Record<string, string>, body: unknown) =>
    request(app())
      .patch('/api/v1/settings/platform')
      .set(headers)
      .send(body as object);

  beforeEach(() => {
    calls = [];
    refuse = undefined;
    sessions = new Map([
      ['viewer', session('viewer')],
      ['auditor', session('auditor')],
      ['admin', session('admin')],
      ['temp-admin', session('admin', { mustChangePassword: true })],
    ]);
  });

  describe('who may read', () => {
    it('needs credentials', async () => {
      expect((await request(app()).get('/api/v1/settings/platform')).status).toBe(401);
      expect(calls).toEqual([]);
    });

    it.each(['viewer', 'auditor', 'admin'])(
      'lets a %s read, no setting is a secret',
      async (id) => {
        const res = await request(app()).get('/api/v1/settings/platform').set(as(id));
        expect(res.status).toBe(200);
      },
    );

    it('lets the admin token read', async () => {
      const res = await request(app())
        .get('/api/v1/settings/platform')
        .set({ Authorization: `Bearer ${TOKEN}` });
      expect(res.status).toBe(200);
    });

    it('answers with the groups, the deployment list and when and by whom it was last changed', async () => {
      const res = await request(app()).get('/api/v1/settings/platform').set(as('viewer'));
      expect(res.body).toEqual({
        groups: view.groups,
        deployment: view.deployment,
        updatedAt: '2026-11-12T10:00:00.000Z',
        updatedBy: 'user:admin@acme.com',
      });
    });

    it('answers null for when nothing was ever changed', async () => {
      const bare: PlatformSettingsView = { ...view, updatedAt: null, updatedBy: null };
      const app2 = createTestApp({
        platformSettings: { ...platformSettings, view: () => Promise.resolve(bare) },
        auth,
        config: { publicUrl: PUBLIC, adminToken: TOKEN },
      });
      const res = await request(app2).get('/api/v1/settings/platform').set(as('viewer'));
      expect(res.body).toMatchObject({ updatedAt: null, updatedBy: null });
    });
  });

  describe('who may change', () => {
    it('needs credentials', async () => {
      expect((await patch({}, { changes: { 'scan.concurrency': 4 } })).status).toBe(401);
      expect(calls).toEqual([]);
    });

    it('is for admins only, a viewer and an auditor are refused', async () => {
      for (const id of ['viewer', 'auditor']) {
        const res = await patch({ ...as(id), ...change }, { changes: { 'scan.concurrency': 4 } });
        expect(res.status, id).toBe(403);
        expect(res.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
      }
      expect(calls).toEqual([]);
    });

    it('lets an admin and the admin token, and needs no CSRF token with the token', async () => {
      expect((await patch(admin, { changes: { 'scan.concurrency': 4 } })).status).toBe(200);
      expect(
        (await patch({ Authorization: `Bearer ${TOKEN}` }, { changes: { 'scan.concurrency': 4 } }))
          .status,
      ).toBe(200);
    });

    it('checks the CSRF token and the origin of an admin session', async () => {
      for (const headers of [
        as('admin'),
        { ...as('admin'), 'X-CSRF-Token': CSRF },
        { ...as('admin'), Origin: PUBLIC },
      ]) {
        const res = await patch(headers, { changes: { 'scan.concurrency': 4 } });
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ error: { code: 'CSRF_REJECTED' } });
      }
      expect(calls).toEqual([]);
    });

    it('is closed to an admin who must still choose a password', async () => {
      const res = await patch(
        { ...as('temp-admin'), ...change },
        { changes: { 'scan.concurrency': 4 } },
      );
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } });
    });
  });

  describe('PATCH /settings/platform', () => {
    it('passes the changes, with null for a reset, and who and why, to the service', async () => {
      await patch(admin, {
        changes: {
          'scan.concurrency': 4,
          'review.concurrency': null,
          'git.allowedHosts': ['github.com'],
        },
        reason: 'More repos now',
      });
      expect(calls).toEqual([
        {
          method: 'update',
          args: [
            {
              'scan.concurrency': 4,
              'review.concurrency': null,
              'git.allowedHosts': ['github.com'],
            },
            expect.objectContaining({
              actor: 'user:alice@acme.com',
              reason: 'More repos now',
            }) as AuditContext,
          ],
        },
      ]);
    });

    it('answers with the settings after the change', async () => {
      const res = await patch(admin, { changes: { 'scan.concurrency': 4 } });
      expect(res.body).toMatchObject({ groups: view.groups, updatedBy: 'user:admin@acme.com' });
    });

    it.each([
      ['no body', undefined],
      ['no changes', {}],
      ['changes that is not an object', { changes: 4 }],
      [
        'a value that is not a number, a text or a list',
        { changes: { 'scan.concurrency': { a: 1 } } },
      ],
      ['a list with a number in it', { changes: { 'git.allowedHosts': [1] } }],
      ['an unknown field', { changes: { 'scan.concurrency': 4 }, extra: true }],
      ['an empty reason', { changes: { 'scan.concurrency': 4 }, reason: '' }],
    ])('refuses %s before it reaches the service', async (_name, body) => {
      const res = await patch(admin, body);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(calls).toEqual([]);
    });

    it("shows the service's reasons when a value is outside its limits", async () => {
      refuse = new ValidationError(['scan.concurrency: Too big: expected number to be <=32']);
      const res = await patch(admin, { changes: { 'scan.concurrency': 99 } });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect((res.body as { error: { message: string } }).error.message).toContain(
        'scan.concurrency: Too big: expected number to be <=32',
      );
    });
  });
});
