import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../src/auth/roles.js';
import type { AuthService } from '../../src/auth/service.js';
import type { SessionView } from '../../src/auth/sessions.js';
import type { AnalyticsReport } from '../../src/analytics/report.js';
import type { AnalyticsService } from '../../src/services/analytics.js';
import { createTestApp } from '../helpers/app.js';

const CSRF = 'csrf-token-of-the-session-0123456789';
const report: AnalyticsReport = {
  dataAsOf: new Date('2026-11-20T00:00:00Z'),
  caught: 4,
  byConfidence: { high: 3, possible: 1 },
  byOutcome: { open: 2, fixed: 1, overridden: 1 },
  byStage: [{ stage: 'deploy', total: 1, byConfidence: { high: 1 } }],
  trend: [{ weekStart: new Date('2026-11-02T00:00:00Z'), total: 2, byConfidence: { high: 2 } }],
  byRepo: [{ repo: 'cart', caughtIn: 3, causedAsProvider: 0 }],
  agentQuality: {
    byRepo: [{ repo: 'cart', posted: 3, handled: 1, rate: 1 / 3 }],
    byCategory: [{ category: 'cross_repo_breaking', posted: 4, handled: 1, rate: 0.25 }],
  },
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

describe('GET /api/v1/analytics', () => {
  let asked: Parameters<AnalyticsService['report']>[0][];
  let sessions: Map<string, SessionView>;
  const auth: AuthService = {
    signIn: () => Promise.reject(new Error('unused')),
    changePassword: () => Promise.reject(new Error('unused')),
    session: (id) => Promise.resolve(id === undefined ? undefined : sessions.get(id)),
    logout: () => Promise.resolve(),
  };
  const analytics: AnalyticsService = {
    report: (filters) => {
      asked.push(filters);
      return Promise.resolve(report);
    },
  };
  const app = () => createTestApp({ auth, analytics });
  const as = (role: Role) => ({ Cookie: `crr_session=${role}-token` });

  beforeEach(() => {
    asked = [];
    sessions = new Map([
      ['viewer-token', session('viewer')],
      ['auditor-token', session('auditor')],
      ['admin-token', session('admin')],
    ]);
  });

  it.each(['viewer', 'auditor', 'admin'] as const)('is read by a %s', async (role) => {
    const res = await request(app()).get('/api/v1/analytics').set(as(role));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      dataAsOf: '2026-11-20T00:00:00.000Z',
      caught: 4,
      byConfidence: { high: 3, possible: 1 },
      trend: [{ weekStart: '2026-11-02T00:00:00.000Z', total: 2 }],
      byRepo: [{ repo: 'cart', caughtIn: 3, causedAsProvider: 0 }],
    });
  });

  it('answers 401 without a session', async () => {
    const res = await request(app()).get('/api/v1/analytics');
    expect(res.status).toBe(401);
    expect(asked).toEqual([]);
  });

  it('passes the day range and the filters on, the days as UTC midnight', async () => {
    const res = await request(app())
      .get('/api/v1/analytics')
      .query({
        from: '2026-11-01',
        to: '2026-11-30',
        repo: 'cart',
        kind: 'component',
        confidence: 'high',
        stage: 'consumer-build',
        outcome: 'open',
      })
      .set(as('viewer'));
    expect(res.status).toBe(200);
    expect(asked).toEqual([
      {
        from: new Date('2026-11-01T00:00:00Z'),
        to: new Date('2026-11-30T00:00:00Z'),
        repo: 'cart',
        kind: 'component',
        confidence: 'high',
        stage: 'consumer-build',
        outcome: 'open',
      },
    ]);
  });

  it('passes nothing for a query with no filters', async () => {
    await request(app()).get('/api/v1/analytics').set(as('viewer'));
    expect(asked).toEqual([{}]);
  });

  it('accepts the values for a finding about no contract or stored before outcomes', async () => {
    const res = await request(app())
      .get('/api/v1/analytics')
      .query({ kind: 'none', stage: 'none', confidence: 'unrecorded', outcome: 'unrecorded' })
      .set(as('viewer'));
    expect(res.status).toBe(200);
  });

  it.each([
    ['a date that is not a date', { from: 'yesterday' }],
    ['a date with a time', { from: '2026-11-01T10:00:00Z' }],
    ['a range that runs backwards', { from: '2026-11-30', to: '2026-11-01' }],
    ['a contract kind that does not exist', { kind: 'widget' }],
    ['an outcome that does not exist', { outcome: 'lost' }],
    ['a confidence that does not exist', { confidence: 'certain' }],
    ['a stage that does not exist', { stage: 'moon' }],
    ['a repo id that is not one', { repo: '../etc' }],
    ['a parameter it does not know', { team: 'a' }],
  ])('refuses %s with 400', async (_label, query) => {
    const res = await request(app()).get('/api/v1/analytics').query(query).set(as('viewer'));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    expect(asked).toEqual([]);
  });

  it('answers with the shape the spec describes', async () => {
    const res = await request(app()).get('/api/v1/analytics').set(as('viewer'));
    expect(Object.keys(res.body as object).sort()).toEqual(
      [
        'agentQuality',
        'byConfidence',
        'byOutcome',
        'byRepo',
        'byStage',
        'caught',
        'dataAsOf',
        'trend',
      ].sort(),
    );
  });
});
