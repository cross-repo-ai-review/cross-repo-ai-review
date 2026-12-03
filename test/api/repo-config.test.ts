import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../src/auth/roles.js';
import type { AuthService } from '../../src/auth/service.js';
import type { SessionView } from '../../src/auth/sessions.js';
import { RepoNotRegisteredError } from '../../src/brain/errors.js';
import { ValidationError } from '../../src/lib/errors.js';
import type { RepoConfigService, RepoConfigView } from '../../src/repo-config/service.js';
import { createTestApp } from '../helpers/app.js';

const PUBLIC = 'http://localhost:3000';
const CSRF = 'csrf-token-of-the-session-0123456789';
const view: RepoConfigView = {
  repoId: 'payroll',
  file: {
    state: 'invalid',
    commitSha: 'b'.repeat(40),
    readAt: new Date('2026-11-12T10:00:00.000Z'),
    errors: [{ path: 'gate.mode', message: 'Invalid option' }],
    warnings: [],
  },
  override: { updatedAt: new Date('2026-11-12T11:00:00.000Z'), updatedBy: 'user:admin@acme.com' },
  settings: [
    {
      key: 'gate.mode',
      label: 'Gate Mode',
      description: 'Advisory or blocking.',
      kind: 'choice',
      options: ['advisory', 'blocking'],
      default: 'advisory',
      value: 'blocking',
      source: 'repo-override',
      platformValue: 'advisory',
      platformSource: 'default',
    },
  ],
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

describe('repo config API', () => {
  let sessions: Map<string, SessionView>;
  let changes: {
    repoId: string;
    changes: Record<string, unknown>;
    actor: string;
    reason?: string;
  }[];
  let failure: Error | undefined;
  const auth: AuthService = {
    signIn: () => Promise.reject(new Error('unused')),
    changePassword: () => Promise.reject(new Error('unused')),
    session: (id) => Promise.resolve(id === undefined ? undefined : sessions.get(id)),
    logout: () => Promise.resolve(),
  };
  const repoConfig: RepoConfigService = {
    view: (repoId) =>
      failure === undefined ? Promise.resolve({ ...view, repoId }) : Promise.reject(failure),
    change: (repoId, c, ctx) => {
      changes.push({
        repoId,
        changes: c,
        actor: ctx.actor,
        ...(ctx.reason && { reason: ctx.reason }),
      });
      return failure === undefined ? Promise.resolve(view) : Promise.reject(failure);
    },
  };
  const app = () => createTestApp({ repoConfig, auth, config: { publicUrl: PUBLIC } });
  const as = (id: string) => ({ Cookie: `crr_session=${id}` });
  const write = { 'X-CSRF-Token': CSRF, Origin: PUBLIC };
  const patch = (headers: Record<string, string>, body: unknown) =>
    request(app())
      .patch('/api/v1/repos/payroll/config')
      .set(headers)
      .send(body as object);

  beforeEach(() => {
    changes = [];
    failure = undefined;
    sessions = new Map([
      ['viewer', session('viewer')],
      ['auditor', session('auditor')],
      ['admin', session('admin')],
    ]);
  });

  it('needs credentials to read', async () => {
    expect((await request(app()).get('/api/v1/repos/payroll/config')).status).toBe(401);
  });

  it.each(['viewer', 'auditor', 'admin'])('lets a %s read, with dates as text', async (id) => {
    const res = await request(app()).get('/api/v1/repos/payroll/config').set(as(id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ...view,
      file: { ...view.file, readAt: '2026-11-12T10:00:00.000Z' },
      override: { updatedAt: '2026-11-12T11:00:00.000Z', updatedBy: 'user:admin@acme.com' },
    });
  });

  it('answers 404 for a repo that is not registered', async () => {
    failure = new RepoNotRegisteredError('nobody');
    const res = await request(app()).get('/api/v1/repos/nobody/config').set(as('viewer'));
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: { code: 'REPO_NOT_FOUND' } });
  });

  it('lets only an admin change, and with the CSRF token and origin', async () => {
    const body = { changes: { 'gate.mode': 'blocking' } };
    expect((await patch({}, body)).status).toBe(401);
    for (const id of ['viewer', 'auditor'])
      expect((await patch({ ...as(id), ...write }, body)).status).toBe(403);
    expect((await patch(as('admin'), body)).status).toBe(403);
    expect(changes).toEqual([]);
    expect((await patch({ ...as('admin'), ...write }, { ...body, reason: 'Pilot' })).status).toBe(
      200,
    );
    expect(changes).toEqual([
      {
        repoId: 'payroll',
        changes: body.changes,
        actor: expect.stringContaining('alice@acme.com') as string,
        reason: 'Pilot',
      },
    ]);
  });

  it('refuses a body of the wrong shape before the service sees it', async () => {
    const headers = { ...as('admin'), ...write };
    for (const body of [
      {},
      { changes: 'x' },
      { changes: { a: true } },
      { changes: { a: { b: 1 } } },
      { changes: {}, extra: true },
    ])
      expect((await patch(headers, body)).status).toBe(400);
    expect(changes).toEqual([]);
  });

  it('passes on the reason the service gives for a refused value', async () => {
    failure = new ValidationError(['gate.mode: Invalid option']);
    const res = await patch({ ...as('admin'), ...write }, { changes: { 'gate.mode': 'strict' } });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  });
});
