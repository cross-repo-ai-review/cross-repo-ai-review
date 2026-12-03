import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { InvalidCursorError } from '../../src/lib/cursor.js';
import type { HubService, Page } from '../../src/services/hub.js';
import { RepoNotRegisteredError } from '../../src/services/hub.js';
import { createTestApp } from '../helpers/app.js';

const TOKEN = 'hub-test-token-0123456789-abcdefghij';
const auth = { Authorization: `Bearer ${TOKEN}` };
const empty = { items: [], nextCursor: null, total: 0 };

describe('hub API', () => {
  let calls: { method: string; args: unknown[] }[];

  const record =
    (method: string, result: unknown = empty) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return Promise.resolve(result);
    };
  const hub: HubService = {
    deletionPreview: () => Promise.reject(new Error('unused')),
    getRecommendedPrompt: record('getRecommendedPrompt', {
      repoId: 'host',
      state: 'already-set',
    }) as HubService['getRecommendedPrompt'],
    listRepos: record('listRepos') as HubService['listRepos'],
    getRepo: record('getRepo', { repoId: 'host' }) as HubService['getRepo'],
    listVersions: record('listVersions') as HubService['listVersions'],
    listContracts: record('listContracts') as HubService['listContracts'],
    listProblems: record('listProblems') as HubService['listProblems'],
    listReviews: record('listReviews') as HubService['listReviews'],
    getReview: record('getReview', { repo: 'host' }) as HubService['getReview'],
    listScans: record('listScans') as HubService['listScans'],
    listAudit: record('listAudit') as HubService['listAudit'],
    suggestRepos: record('suggestRepos') as HubService['suggestRepos'],
  };
  const app = () => createTestApp({ hub, config: { adminToken: TOKEN } });
  const get = (path: string) => request(app()).get(path).set(auth);

  beforeEach(() => {
    calls = [];
  });

  describe('the recommended review prompt', () => {
    it('is read by any signed-in role, for the repo in the path', async () => {
      const res = await get('/api/v1/repos/host/recommended-review-prompt');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ repoId: 'host', state: 'already-set' });
      expect(calls.at(-1)).toEqual({ method: 'getRecommendedPrompt', args: ['host'] });
    });

    it('is refused without credentials, and a bad repo id is refused before the service is asked', async () => {
      expect(
        (await request(app()).get('/api/v1/repos/host/recommended-review-prompt')).status,
      ).toBe(401);
      calls = [];
      const bad = await get('/api/v1/repos/%24bad/recommended-review-prompt');
      expect(bad.status).toBe(400);
      expect(calls).toEqual([]);
    });
  });

  describe('the repo table', () => {
    const asked = async (query: string) => {
      const res = await get(`/api/v1/repos${query}`);
      return { res, args: calls.at(-1)?.args[0] };
    };

    it('lists by repo id, ascending, 50 at a time, unless asked otherwise', async () => {
      const { res, args } = await asked('');
      expect(res.status).toBe(200);
      expect(args).toEqual({ limit: 50, sort: 'repoId', order: 'asc' });
    });

    it('passes the search, sort, order and cursor on', async () => {
      const { args } = await asked(
        '?q=%20cart%20&sort=trackedBranch&order=desc&limit=20&cursor=abc',
      );
      expect(args).toEqual({
        limit: 20,
        cursor: 'abc',
        q: 'cart',
        sort: 'trackedBranch',
        order: 'desc',
      });
    });

    it.each([
      ['sort=password'],
      ['sort=brain'],
      ['order=sideways'],
      ['q='],
      ['q=%20%20'],
      [`q=${'x'.repeat(101)}`],
    ])('refuses %s with 400', async (query) => {
      const { res } = await asked(`?${query}`);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(calls).toEqual([]);
    });
  });

  describe('paging', () => {
    it.each(['/api/v1/repos/host/versions', '/api/v1/suggestions/repos'])(
      '%s defaults to 50 items and passes a cursor through untouched',
      async (path) => {
        expect((await get(path)).status).toBe(200);
        expect((await get(`${path}?limit=7&cursor=abc_-123`)).status).toBe(200);
        const pages = calls.map((c) => c.args.at(-1) as Page);
        expect(pages[0]).toEqual({ limit: 50 });
        expect(pages[1]).toEqual({ limit: 7, cursor: 'abc_-123' });
      },
    );

    it.each(['0', '201', '-1', '1.5', 'many', ''])('refuses limit=%s', async (limit) => {
      const res = await get(`/api/v1/repos?limit=${limit}`);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(calls).toEqual([]);
    });

    it('accepts the largest page and the smallest', async () => {
      expect((await get('/api/v1/repos?limit=200')).status).toBe(200);
      expect((await get('/api/v1/repos?limit=1')).status).toBe(200);
    });

    it('refuses a cursor that is empty or too long', async () => {
      expect((await get('/api/v1/repos?cursor=')).status).toBe(400);
      expect((await get(`/api/v1/repos?cursor=${'a'.repeat(2_001)}`)).status).toBe(400);
    });

    it('answers a cursor the service rejects with 400 INVALID_CURSOR', async () => {
      const failing = createTestApp({
        config: { adminToken: TOKEN },
        hub: { ...hub, listRepos: () => Promise.reject(new InvalidCursorError()) },
      });
      const res = await request(failing).get('/api/v1/repos?cursor=zzz').set(auth);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'INVALID_CURSOR' } });
    });
  });

  describe('repo routes', () => {
    it('pass the repo id to the service', async () => {
      await get('/api/v1/repos/host');
      await get('/api/v1/repos/my.repo-2_x/versions');
      await get('/api/v1/repos/host/versions');
      expect(calls.map((c) => [c.method, c.args[0]])).toEqual([
        ['getRepo', 'host'],
        ['listVersions', 'my.repo-2_x'],
        ['listVersions', 'host'],
      ]);
    });

    it('does not have the graph route any more, so nothing reaches the service for it', async () => {
      expect((await get('/api/v1/repos/host/graph')).status).toBe(404);
      expect(calls).toEqual([]);
    });

    it.each(['-bad', '.bad', '_bad', 'a'.repeat(101), 'bad%20id', 'bad$', 'a%00b'])(
      'refuse the repo id %s',
      async (id) => {
        for (const suffix of ['', '/versions']) {
          const res = await get(`/api/v1/repos/${id}${suffix}`);
          expect(res.status, `${id}${suffix}`).toBe(400);
        }
        expect(calls).toEqual([]);
      },
    );

    it('answer 404 for a repo that is not registered', async () => {
      const missing = createTestApp({
        config: { adminToken: TOKEN },
        hub: { ...hub, getRepo: () => Promise.reject(new RepoNotRegisteredError('ghost')) },
      });
      const res = await request(missing).get('/api/v1/repos/ghost').set(auth);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'REPO_NOT_FOUND' } });
    });

    it('send what the service returns', async () => {
      const res = await get('/api/v1/repos/host');
      expect(res.body).toEqual({ repoId: 'host' });
    });
  });

  describe('problems', () => {
    it('asks for the path order, 50 at a time, unless asked otherwise', async () => {
      await get('/api/v1/repos/host/problems');
      expect(calls[0]?.method).toBe('listProblems');
      expect(calls[0]?.args).toEqual(['host', { limit: 50, sort: 'path', order: 'asc' }]);
    });

    it('passes the search, the sort, the order and the cursor on', async () => {
      await get(
        '/api/v1/repos/host/problems?q=%20syntax%20&sort=message&order=desc&limit=5&cursor=xyz',
      );
      expect(calls[0]?.args).toEqual([
        'host',
        { limit: 5, cursor: 'xyz', q: 'syntax', sort: 'message', order: 'desc' },
      ]);
    });

    it('refuses a sort it does not know, and a repo id that is not one', async () => {
      expect((await get('/api/v1/repos/host/problems?sort=line')).status).toBe(400);
      expect((await get('/api/v1/repos/-bad/problems')).status).toBe(400);
      expect(calls).toEqual([]);
    });
  });

  describe('contracts', () => {
    it('asks for the most used first, 50 at a time, unless asked otherwise', async () => {
      await get('/api/v1/contracts');
      expect(calls[0]?.method).toBe('listContracts');
      expect(calls[0]?.args).toEqual([{ limit: 50, sort: 'consumerRepos', order: 'desc' }]);
    });

    it('passes the search, the provider, the sort, the order and the cursor on', async () => {
      await get(
        '/api/v1/contracts?q=%20Button%20&providerRepo=host&sort=contractId&order=asc&limit=5&cursor=xyz',
      );
      expect(calls[0]?.args).toEqual([
        {
          limit: 5,
          cursor: 'xyz',
          q: 'Button',
          providerRepo: 'host',
          sort: 'contractId',
          order: 'asc',
        },
      ]);
    });

    it('refuses a sort it does not know, and a provider that is not a repo id', async () => {
      expect((await get('/api/v1/contracts?sort=name')).status).toBe(400);
      expect((await get('/api/v1/contracts?providerRepo=a%20b')).status).toBe(400);
      expect(calls).toEqual([]);
    });
  });

  describe('reviews', () => {
    const SHA = 'a'.repeat(40);

    it('asks for the newest change first, 50 at a time, unless asked otherwise', async () => {
      await get('/api/v1/reviews');
      expect(calls[0]?.method).toBe('listReviews');
      expect(calls[0]?.args).toEqual([{ limit: 50, sort: 'updatedAt', order: 'desc' }]);
    });

    it('passes the filters, the search, the sort, the order and the cursor on', async () => {
      await get(
        '/api/v1/reviews?repo=host&status=failed&verdict=safe&q=%20feat%20&sort=pr&order=asc&limit=5&cursor=xyz',
      );
      expect(calls[0]?.args).toEqual([
        {
          limit: 5,
          cursor: 'xyz',
          repo: 'host',
          status: 'failed',
          verdict: 'safe',
          q: 'feat',
          sort: 'pr',
          order: 'asc',
        },
      ]);
    });

    it('refuses a sort, status or verdict it does not know', async () => {
      for (const query of ['sort=title', 'status=done', 'verdict=bad'])
        expect((await get(`/api/v1/reviews?${query}`)).status).toBe(400);
      expect(calls).toEqual([]);
    });

    it('reads one review by repo, PR number and commit', async () => {
      expect((await get(`/api/v1/reviews/host/7/${SHA}`)).status).toBe(200);
      expect(calls[0]?.method).toBe('getReview');
      expect(calls[0]?.args).toEqual([{ repo: 'host', pr: 7, headSha: SHA }]);
    });

    it('refuses a PR number or a commit that is not one', async () => {
      for (const path of [
        `/api/v1/reviews/host/0/${SHA}`,
        `/api/v1/reviews/host/x/${SHA}`,
        '/api/v1/reviews/host/7/abc',
      ])
        expect((await get(path)).status).toBe(400);
      expect(calls).toEqual([]);
    });
  });

  describe('scans', () => {
    it('asks for the newest change first, 50 at a time, unless asked otherwise', async () => {
      await get('/api/v1/scans');
      expect(calls[0]?.args).toEqual([{ limit: 50, sort: 'updatedAt', order: 'desc' }]);
    });

    it('filters by repo and status, and passes the search, sort, order and cursor on', async () => {
      await get(
        '/api/v1/scans?repoId=host&status=dead&limit=5&q=%20abc%20&sort=attempts&order=asc&cursor=xyz',
      );
      expect(calls[0]?.args).toEqual([
        {
          limit: 5,
          cursor: 'xyz',
          repoId: 'host',
          status: 'dead',
          q: 'abc',
          sort: 'attempts',
          order: 'asc',
        },
      ]);
    });

    it.each([
      'status=done',
      'status=DEAD',
      'repoId=-bad',
      'repoId=',
      'sort=error',
      'order=up',
      'q=',
      `q=${'x'.repeat(101)}`,
    ])('refuses %s', async (q) => {
      expect((await get(`/api/v1/scans?${q}`)).status).toBe(400);
      expect(calls).toEqual([]);
    });
  });

  describe('audit', () => {
    it('asks for the newest first, 50 at a time, unless asked otherwise', async () => {
      await get('/api/v1/audit');
      expect(calls[0]?.args).toEqual([{ limit: 50, sort: 'at', order: 'desc' }]);
    });

    it('filters by actor, action and target, and passes the search, sort, order and cursor on', async () => {
      await get(
        '/api/v1/audit?actor=alice&action=repo.register&targetId=host&q=%20ho%20&sort=actor&order=asc&limit=5&cursor=xyz',
      );
      expect(calls[0]?.args).toEqual([
        {
          limit: 5,
          cursor: 'xyz',
          actor: 'alice',
          action: 'repo.register',
          targetId: 'host',
          q: 'ho',
          sort: 'actor',
          order: 'asc',
        },
      ]);
    });

    it('refuses a sort it does not know', async () => {
      expect((await get('/api/v1/audit?sort=details')).status).toBe(400);
    });

    it('refuses empty or oversized filters', async () => {
      expect((await get('/api/v1/audit?actor=')).status).toBe(400);
      expect((await get(`/api/v1/audit?action=${'a'.repeat(65)}`)).status).toBe(400);
      expect((await get(`/api/v1/audit?targetId=${'a'.repeat(301)}`)).status).toBe(400);
      expect(calls).toEqual([]);
    });
  });
});
