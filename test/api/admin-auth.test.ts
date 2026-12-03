import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { HubService } from '../../src/services/hub.js';
import { noSessions } from '../../src/auth/service.js';
import type { ProviderAdminService } from '../../src/services/provider-admin.js';
import { createTestApp } from '../helpers/app.js';

const unusedProviders: ProviderAdminService = {
  list: () => Promise.reject(new Error('unused')),
  get: () => Promise.reject(new Error('unused')),
  add: () => Promise.reject(new Error('unused')),
  setEnabled: () => Promise.reject(new Error('unused')),
  remove: () => Promise.reject(new Error('unused')),
  test: () => Promise.reject(new Error('unused')),
  roles: () => Promise.reject(new Error('unused')),
  setRoles: () => Promise.reject(new Error('unused')),
};
const TOKEN = 'a'.repeat(16) + 'B'.repeat(16) + '0123456789';
const emptyPage = { items: [], nextCursor: null, total: 0 };

const hub: HubService = {
  deletionPreview: () => Promise.reject(new Error('unused')),
  getRecommendedPrompt: () => Promise.reject(new Error('unused')),
  listRepos: () => Promise.resolve(emptyPage),
  getRepo: () => Promise.reject(new Error('unused')),
  listVersions: () => Promise.resolve(emptyPage),
  listReviews: () => Promise.resolve(emptyPage),
  getReview: () => Promise.reject(new Error('unused')),
  listProblems: () => Promise.reject(new Error('unused')),
  listContracts: () => Promise.resolve(emptyPage),
  listScans: () => Promise.resolve(emptyPage),
  listAudit: () => Promise.resolve(emptyPage),
  suggestRepos: () => Promise.resolve(emptyPage),
};
const app = (adminToken: string | null = TOKEN) =>
  createTestApp({ hub, config: adminToken === null ? {} : { adminToken } });

describe('admin token', () => {
  it('lets a request with the right token through', async () => {
    const res = await request(app()).get('/api/v1/repos').set('Authorization', `Bearer ${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(emptyPage);
  });

  it('accepts the scheme in any case, as HTTP does', async () => {
    for (const scheme of ['bearer', 'BEARER', 'Bearer'])
      expect(
        (await request(app()).get('/api/v1/repos').set('Authorization', `${scheme} ${TOKEN}`))
          .status,
      ).toBe(200);
  });

  it.each([
    ['no header', undefined],
    ['an empty header', ''],
    ['the token without a scheme', TOKEN],
    ['another scheme', `Basic ${TOKEN}`],
    ['a scheme without a token', 'Bearer'],
    ['a scheme and a space only', 'Bearer '],
    ['a wrong token', `Bearer ${TOKEN}x`],
    ['a token that is a prefix of the right one', `Bearer ${TOKEN.slice(0, -1)}`],
    ['the right token in other case', `Bearer ${TOKEN.toUpperCase()}`],
    ['two tokens', `Bearer ${TOKEN} ${TOKEN}`],
    ['text before the scheme', `x Bearer ${TOKEN}`],
    ['the scheme inside another word', `NotBearer ${TOKEN}`],
    ['a token with two spaces after the scheme', `Bearer  ${TOKEN}`],
  ])('refuses %s with 401 and says how to authenticate', async (_name, header) => {
    const req = request(app()).get('/api/v1/repos');
    const res = await (header === undefined ? req : req.set('Authorization', header));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(res.body).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
  });

  it('keeps the endpoints shut, with 401, while no token is set up and nobody is signed in', async () => {
    const hubApp = app(null);
    for (const header of [undefined, `Bearer ${TOKEN}`, 'Bearer ', 'Bearer undefined']) {
      const req = request(hubApp).get('/api/v1/repos');
      const res = await (header === undefined ? req : req.set('Authorization', header));
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    }
  });

  it('guards every hub route', async () => {
    const a = app();
    for (const path of [
      '/api/v1/repos',
      '/api/v1/repos/host',
      '/api/v1/repos/host/versions',
      '/api/v1/scans',
      '/api/v1/audit',
    ])
      expect((await request(a).get(path)).status, path).toBe(401);
  });

  it('guards the brain queries like the hub reads', async () => {
    const a = createTestApp({
      hub,
      config: { adminToken: TOKEN },
      impact: {
        find: () => Promise.reject(new Error('reached the handler')),
      },
    });
    for (const path of ['/api/v1/repos/host/impact', '/api/v1/consumers'])
      expect((await request(a).get(path)).status, path).toBe(401);
    expect(
      (await request(a).get('/api/v1/repos/host/impact').set('Authorization', 'Bearer wrong'))
        .status,
    ).toBe(401);
    // With the token the request reaches the handler (here: validation, or the failing stub).
    const bearer = `Bearer ${TOKEN}`;
    expect(
      (await request(a).get('/api/v1/repos/host/impact').set('Authorization', bearer)).status,
    ).toBe(500);
    expect((await request(a).get('/api/v1/consumers').set('Authorization', bearer)).status).toBe(
      400, // validation, not authentication
    );
  });

  it('keeps the brain queries shut when no admin token is set up and nobody is signed in', async () => {
    const a = createTestApp({ hub });
    for (const path of ['/api/v1/repos/host/impact', '/api/v1/consumers'])
      expect((await request(a).get(path)).status, path).toBe(401);
  });

  it('throttles a caller that keeps sending wrong tokens, and never counts right ones', async () => {
    const a = app();
    for (let i = 0; i < 40; i += 1)
      expect(
        (await request(a).get('/api/v1/repos').set('Authorization', `Bearer ${TOKEN}`)).status,
      ).toBe(200);
    for (let i = 0; i < 20; i += 1)
      expect(
        (await request(a).get('/api/v1/repos').set('Authorization', 'Bearer wrong')).status,
      ).toBe(401);
    const blocked = await request(a).get('/api/v1/repos').set('Authorization', 'Bearer wrong');
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({ error: { code: 'RATE_LIMITED' } });
  });

  it('does not log the token it was given', async () => {
    const lines: string[] = [];
    const { Writable } = await import('node:stream');
    const { createLogger } = await import('../../src/lib/logger.js');
    const { createApp } = await import('../../src/app.js');
    const { testConfig } = await import('../helpers/app.js');
    const { createReadinessService } = await import('../../src/services/readiness.js');
    const logger = createLogger(
      'info',
      new Writable({
        write(chunk: Buffer, _enc, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
    );
    const logged = createApp({
      config: { ...testConfig, adminToken: TOKEN },
      logger,
      readiness: createReadinessService([], { timeoutMs: 100, logger }),
      consumers: { find: () => Promise.reject(new Error('unused')) },
      impact: { find: () => Promise.reject(new Error('unused')) },
      webhooks: { handle: () => Promise.reject(new Error('unused')) },
      hub,
      auth: noSessions,
      analytics: { report: () => Promise.reject(new Error('unused')) },
      usersService: {
        list: () => Promise.reject(new Error('unused')),
        get: () => Promise.reject(new Error('unused')),
        add: () => Promise.reject(new Error('unused')),
        update: () => Promise.reject(new Error('unused')),
        resetPassword: () => Promise.reject(new Error('unused')),
        delete: () => Promise.reject(new Error('unused')),
      },
      mail: {
        settings: () => Promise.reject(new Error('unused')),
        save: () => Promise.reject(new Error('unused')),
        remove: () => Promise.reject(new Error('unused')),
        test: () => Promise.reject(new Error('unused')),
        send: () => Promise.reject(new Error('unused')),
      },
      platformSettings: {
        view: () => Promise.reject(new Error('unused')),
        update: () => Promise.reject(new Error('unused')),
      },
      repoConfig: {
        view: () => Promise.reject(new Error('unused')),
        change: () => Promise.reject(new Error('unused')),
      },
      system: {
        status: () => Promise.reject(new Error('unused')),
        pollNow: () => Promise.reject(new Error('unused')),
      },
      githubApp: {
        settings: () => Promise.reject(new Error('unused')),
        save: () => Promise.reject(new Error('unused')),
        remove: () => Promise.reject(new Error('unused')),
        test: () => Promise.reject(new Error('unused')),
      },
      admin: {
        deleteRepo: () => Promise.reject(new Error('unused')),

        restoreRepo: () => Promise.reject(new Error('unused')),

        purgeRepo: () => Promise.reject(new Error('unused')),
        rerunReview: () => Promise.reject(new Error('unused')),
        checkReviewPrompt: () => Promise.reject(new Error('unused')),
        createRepo: () => Promise.reject(new Error('unused')),
        updateRepo: () => Promise.reject(new Error('unused')),
        enqueueScan: () => Promise.reject(new Error('unused')),
      },
      providers: unusedProviders,
    });
    await request(logged).get('/api/v1/repos').set('Authorization', 'Bearer not-the-token-123456');
    await request(logged).get('/api/v1/repos').set('Authorization', `Bearer ${TOKEN}`);
    const all = lines.join('\n');
    expect(all).toContain('admin request refused');
    expect(all).toContain('the static admin token was used');
    expect(all).not.toContain('not-the-token-123456');
    expect(all).not.toContain(TOKEN);
  });
});
