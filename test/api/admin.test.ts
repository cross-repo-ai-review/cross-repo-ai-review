import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { RepoExistsError, RepoNotRegisteredError } from '../../src/brain/errors.js';
import type { RepoPatch } from '../../src/brain/store.js';
import type { RegisterRepoInput } from '../../src/services/registry.js';
import type { AdminContext, AdminService, EnqueueScanInput } from '../../src/services/admin.js';
import { createTestApp } from '../helpers/app.js';

const TOKEN = 'admin-routes-token-0123456789-abcdef';
const auth = { Authorization: `Bearer ${TOKEN}` };
const sha = 'a'.repeat(40);
const summary = { repoId: 'host', enabled: true };
const scanView = { repoId: 'host', sha, type: 'incremental', status: 'queued' };

describe('admin API', () => {
  let calls: { method: string; args: unknown[] }[];
  let enqueueResult: { accepted: boolean; scan: unknown };

  const admin: AdminService = {
    deleteRepo: () => Promise.reject(new Error('unused')),

    restoreRepo: () => Promise.reject(new Error('unused')),

    purgeRepo: () => Promise.reject(new Error('unused')),
    rerunReview: () => Promise.reject(new Error('unused')),
    checkReviewPrompt: () => Promise.reject(new Error('unused')),
    createRepo: (input: RegisterRepoInput, ctx: AdminContext) => {
      calls.push({ method: 'createRepo', args: [input, ctx] });
      return Promise.resolve(summary as never);
    },
    updateRepo: (repoId: string, patch: RepoPatch, ctx: AdminContext) => {
      calls.push({ method: 'updateRepo', args: [repoId, patch, ctx] });
      return Promise.resolve(summary as never);
    },
    enqueueScan: (repoId: string, input: EnqueueScanInput, ctx: AdminContext) => {
      calls.push({ method: 'enqueueScan', args: [repoId, input, ctx] });
      return Promise.resolve(enqueueResult as never);
    },
  };
  const app = (over: Partial<AdminService> = {}) =>
    createTestApp({
      admin: { ...admin, ...over },
      config: { adminToken: TOKEN, bodyLimit: '1mb' },
    });

  const create = {
    repoId: 'host',
    gitUrl: 'https://github.com/acme/host.git',
    trackedBranch: 'main',
  };

  beforeEach(() => {
    calls = [];
    enqueueResult = { accepted: true, scan: scanView };
  });

  describe('every route', () => {
    it.each([
      ['post', '/api/v1/repos', create],
      ['patch', '/api/v1/repos/host', { enabled: false }],
      ['post', '/api/v1/repos/host/scans', {}],
      ['delete', '/api/v1/repos/host', {}],
      ['post', '/api/v1/repos/host/restore', {}],
      ['post', '/api/v1/repos/host/purge', {}],
      ['post', '/api/v1/repos/host/review-prompt/check', { url: 'https://example.com/p.md' }],
      ['post', `/api/v1/reviews/host/7/${'a'.repeat(40)}/rerun`, {}],
    ] as const)('%s %s needs the admin token', async (method, path, body) => {
      const a = app();
      expect((await request(a)[method](path).send(body)).status).toBe(401);
      expect(
        (await request(a)[method](path).set('Authorization', 'Bearer wrong').send(body)).status,
      ).toBe(401);
      expect(calls).toEqual([]);
    });

    it('stays shut, with 401, while no token is set up and nobody is signed in', async () => {
      const shut = createTestApp({ admin });
      const res = await request(shut).post('/api/v1/repos').set(auth).send(create);
      expect(res.status).toBe(401);
      expect(calls).toEqual([]);
    });

    it('counts wrong tokens across all of them, not per route', async () => {
      const a = app();
      for (let i = 0; i < 7; i += 1) {
        await request(a).post('/api/v1/repos').set('Authorization', 'Bearer wrong').send(create);
        await request(a).patch('/api/v1/repos/host').set('Authorization', 'Bearer wrong').send({});
        await request(a).get('/api/v1/repos').set('Authorization', 'Bearer wrong');
      }
      const blocked = await request(a).get('/api/v1/scans').set('Authorization', 'Bearer wrong');
      expect(blocked.status).toBe(429);
    });
  });

  describe('POST /repos', () => {
    it('registers a repo and answers 201 with where to find it', async () => {
      const res = await request(app())
        .post('/api/v1/repos')
        .set(auth)
        .send({
          ...create,
          host: 'github',
          reviewPromptUrl: 'https://example.com/p.md',
          reason: 'new team',
        });
      expect(res.status).toBe(201);
      expect(res.headers.location).toBe('/api/v1/repos/host');
      expect(res.body).toEqual(summary);
      expect(calls[0]?.args[0]).toEqual({
        ...create,
        host: 'github',
        reviewPromptUrl: 'https://example.com/p.md',
      });
    });

    it('tells the service who is acting and from where', async () => {
      await request(app())
        .post('/api/v1/repos')
        .set(auth)
        .send({ ...create, reason: 'because' });
      const context = calls[0]?.args[1] as AdminContext;
      expect(context.actor).toBe('admin-token');
      expect(context.reason).toBe('because');
      expect(context.requestId).toMatch(/\S+/);
      expect(context.requestId).not.toBe('unknown');
      expect(context.ip).toBeTruthy();
    });

    it('leaves out what was not given', async () => {
      await request(app()).post('/api/v1/repos').set(auth).send(create);
      expect(calls[0]?.args[0]).toEqual(create);
      expect(calls[0]?.args[1]).not.toHaveProperty('reason');
    });

    it.each([
      ['a body that is not JSON', 'text/plain', 'repoId=host'],
      ['no body', undefined, undefined],
    ])('refuses %s', async (_name, type, body) => {
      const req = request(app()).post('/api/v1/repos').set(auth);
      const res = await (type === undefined ? req : req.set('Content-Type', type).send(body));
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });

    it.each([
      ['a missing repoId', { gitUrl: create.gitUrl, trackedBranch: 'main' }],
      ['a missing gitUrl', { repoId: 'host', trackedBranch: 'main' }],
      ['a missing trackedBranch', { repoId: 'host', gitUrl: create.gitUrl }],
      ['a repoId that is not safe', { ...create, repoId: '../etc' }],
      ['a repoId that is too long', { ...create, repoId: 'a'.repeat(101) }],
      ['a gitUrl that is empty', { ...create, gitUrl: '' }],
      [
        'a gitUrl that is too long',
        { ...create, gitUrl: `https://github.com/${'a'.repeat(2_000)}` },
      ],
      ['a trackedBranch that is too long', { ...create, trackedBranch: 'b'.repeat(501) }],
      ['a host that is not an id', { ...create, host: 'Git Hub' }],
      ['a number for the branch', { ...create, trackedBranch: 5 }],
      ['a reason that is empty', { ...create, reason: '' }],
      ['a reason that is too long', { ...create, reason: 'r'.repeat(1_001) }],
      ['a field it does not know, such as a typo', { ...create, trackedbranch: 'main' }],
      ['an attempt to set enabled at creation', { ...create, enabled: false }],
      ['a body that is an array', [create]],
    ])('refuses %s, before anything is recorded', async (_name, body) => {
      const res = await request(app()).post('/api/v1/repos').set(auth).send(body);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(calls).toEqual([]);
    });

    it('refuses a body over the size limit with 413, before the service is called', async () => {
      const small = createTestApp({ admin, config: { adminToken: TOKEN, bodyLimit: '1kb' } });
      const res = await request(small)
        .post('/api/v1/repos')
        .set(auth)
        .send({ ...create, reason: 'r'.repeat(2_000) });
      expect(res.status).toBe(413);
      expect(calls).toEqual([]);
    });

    it('passes on the service refusing a repo that exists', async () => {
      const res = await request(
        app({ createRepo: () => Promise.reject(new RepoExistsError('host')) }),
      )
        .post('/api/v1/repos')
        .set(auth)
        .send(create);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: 'REPO_EXISTS' } });
    });
  });

  describe('checking a review prompt', () => {
    const path = '/api/v1/repos/host/review-prompt/check';
    const answer = { repoId: 'host', url: 'https://example.com/p.md', state: 'readable' };

    it('passes the address and the reason on, and answers 200 with what the service found', async () => {
      const checkReviewPrompt = (...args: unknown[]) => {
        calls.push({ method: 'checkReviewPrompt', args });
        return Promise.resolve(answer);
      };
      const res = await request(
        app({ checkReviewPrompt: checkReviewPrompt as AdminService['checkReviewPrompt'] }),
      )
        .post(path)
        .set(auth)
        .send({ url: 'https://example.com/p.md', reason: 'before saving it' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(answer);
      expect(calls[0]?.args.slice(0, 2)).toEqual(['host', 'https://example.com/p.md']);
      expect((calls[0]?.args[2] as AdminContext).reason).toBe('before saving it');
    });

    it.each([{}, { url: '' }, { url: 'x'.repeat(2_049) }, { url: 5 }])(
      'refuses the body %j before the service is asked',
      async (body) => {
        const res = await request(app()).post(path).set(auth).send(body);
        expect(res.status).toBe(400);
        expect(calls).toEqual([]);
      },
    );
  });

  describe('running a review again', () => {
    const path = `/api/v1/reviews/host/7/${'a'.repeat(40)}/rerun`;

    it('answers 202 with the queued review, and passes the key and the reason', async () => {
      const queued = { repo: 'host', pr: 7, headSha: 'a'.repeat(40), status: 'pending', reruns: 2 };
      const rerunReview = (...args: unknown[]) => {
        calls.push({ method: 'rerunReview', args });
        return Promise.resolve(queued);
      };
      const res = await request(app({ rerunReview: rerunReview as AdminService['rerunReview'] }))
        .post(path)
        .set(auth)
        .send({ reason: 'extractors upgraded' });
      expect(res.status).toBe(202);
      expect(res.body).toEqual(queued);
      expect(calls[0]?.args[0]).toEqual({ repo: 'host', pr: 7, headSha: 'a'.repeat(40) });
      expect((calls[0]?.args[1] as AdminContext).reason).toBe('extractors upgraded');
    });

    it('refuses a path that is not a review before the service is called', async () => {
      const res = await request(app())
        .post('/api/v1/reviews/host/0/nothex/rerun')
        .set(auth)
        .send({});
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });
  });

  describe('deleting a repo', () => {
    const record =
      (method: string, result?: unknown) =>
      (...args: unknown[]) => {
        calls.push({ method, args });
        return Promise.resolve(result);
      };

    it('DELETE answers 200 with the repo and passes the reason', async () => {
      const res = await request(
        app({ deleteRepo: record('deleteRepo', summary) as AdminService['deleteRepo'] }),
      )
        .delete('/api/v1/repos/host')
        .set(auth)
        .send({ reason: 'split up' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(summary);
      expect(calls[0]?.args[0]).toBe('host');
      expect((calls[0]?.args[1] as AdminContext).reason).toBe('split up');
    });

    it('works without a body', async () => {
      const res = await request(
        app({ deleteRepo: record('deleteRepo', summary) as AdminService['deleteRepo'] }),
      )
        .delete('/api/v1/repos/host')
        .set(auth);
      expect(res.status).toBe(200);
    });

    it('restore answers 200 with the repo', async () => {
      const res = await request(
        app({ restoreRepo: record('restoreRepo', summary) as AdminService['restoreRepo'] }),
      )
        .post('/api/v1/repos/host/restore')
        .set(auth)
        .send({});
      expect(res.status).toBe(200);
      expect(calls[0]?.method).toBe('restoreRepo');
    });

    it('purge answers 204', async () => {
      const res = await request(
        app({ purgeRepo: record('purgeRepo') as AdminService['purgeRepo'] }),
      )
        .post('/api/v1/repos/host/purge')
        .set(auth)
        .send({});
      expect(res.status).toBe(204);
      expect(calls[0]?.method).toBe('purgeRepo');
    });

    it('refuses a reason that is not text', async () => {
      const res = await request(app()).delete('/api/v1/repos/host').set(auth).send({ reason: 7 });
      expect(res.status).toBe(400);
    });
  });

  describe('PATCH /repos/{repoId}', () => {
    it('changes a repo and answers 200 with it', async () => {
      const res = await request(app())
        .patch('/api/v1/repos/host')
        .set(auth)
        .send({ trackedBranch: 'develop', enabled: false, reason: 'freeze' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(summary);
      expect(calls[0]?.args[0]).toBe('host');
      expect(calls[0]?.args[1]).toEqual({ trackedBranch: 'develop', enabled: false });
      expect((calls[0]?.args[2] as AdminContext).reason).toBe('freeze');
    });

    it('takes localOnly as a boolean, alone or with the rest, and refuses anything else', async () => {
      await request(app()).patch('/api/v1/repos/host').set(auth).send({ localOnly: true });
      expect(calls[0]?.args[1]).toEqual({ localOnly: true });
      await request(app())
        .patch('/api/v1/repos/host')
        .set(auth)
        .send({ localOnly: false, enabled: true });
      expect(calls[1]?.args[1]).toEqual({ localOnly: false, enabled: true });
      const bad = await request(app())
        .patch('/api/v1/repos/host')
        .set(auth)
        .send({ localOnly: 'yes' });
      expect(bad.status).toBe(400);
      expect(calls).toHaveLength(2);
    });

    it('passes null to remove the review prompt, and leaves out fields not given', async () => {
      await request(app()).patch('/api/v1/repos/host').set(auth).send({ reviewPromptUrl: null });
      expect(calls[0]?.args[1]).toEqual({ reviewPromptUrl: null });
      await request(app()).patch('/api/v1/repos/host').set(auth).send({ enabled: true });
      expect(calls[1]?.args[1]).toEqual({ enabled: true });
    });

    it.each([
      ['nothing to change', {}],
      ['only a reason', { reason: 'why' }],
      ['a field that cannot change (the id)', { repoId: 'other' }],
      ['a field that cannot change (the host)', { host: 'gitlab' }],
      ['enabled that is not a boolean', { enabled: 'false' }],
      ['a prompt that is empty', { reviewPromptUrl: '' }],
      ['a branch that is empty', { trackedBranch: '' }],
    ])('refuses %s', async (_name, body) => {
      const res = await request(app()).patch('/api/v1/repos/host').set(auth).send(body);
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });

    it.each([
      ['the id', { repoId: 'other' }],
      ['the host', { host: 'gitlab' }],
      ['a typo', { trackedbranch: 'dev' }],
    ])('refuses a body that also names %s, rather than ignoring it', async (_name, extra) => {
      const res = await request(app())
        .patch('/api/v1/repos/host')
        .set(auth)
        .send({ enabled: true, ...extra });
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });

    it('refuses a repo id that is not one', async () => {
      const res = await request(app())
        .patch('/api/v1/repos/-bad')
        .set(auth)
        .send({ enabled: true });
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });

    it('answers 404 for a repo that is not registered', async () => {
      const res = await request(
        app({ updateRepo: () => Promise.reject(new RepoNotRegisteredError('ghost')) }),
      )
        .patch('/api/v1/repos/ghost')
        .set(auth)
        .send({ enabled: true });
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'REPO_NOT_FOUND' } });
    });
  });

  describe('POST /repos/{repoId}/scans', () => {
    it('queues a scan and answers 202', async () => {
      const res = await request(app())
        .post('/api/v1/repos/host/scans')
        .set(auth)
        .send({ sha, type: 'full', force: true, reason: 'retry' });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ accepted: true, scan: scanView });
      expect(calls[0]?.args[0]).toBe('host');
      expect(calls[0]?.args[1]).toEqual({ sha, type: 'full', force: true });
      expect((calls[0]?.args[2] as AdminContext).reason).toBe('retry');
    });

    it('answers 200, not 202, when nothing was queued', async () => {
      enqueueResult = { accepted: false, scan: { ...scanView, status: 'succeeded' } };
      const res = await request(app()).post('/api/v1/repos/host/scans').set(auth).send({});
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ accepted: false });
    });

    it('defaults to an incremental scan of the branch head, without force, with or without a body', async () => {
      await request(app()).post('/api/v1/repos/host/scans').set(auth).send({});
      await request(app()).post('/api/v1/repos/host/scans').set(auth);
      expect(calls.map((c) => c.args[1])).toEqual([
        { type: 'incremental', force: false },
        { type: 'incremental', force: false },
      ]);
    });

    it.each([
      ['a short sha', { sha: 'abc123' }],
      ['an uppercase sha', { sha: 'A'.repeat(40) }],
      ['a branch name instead of a sha', { sha: 'main' }],
      ['a type that does not exist', { type: 'partial' }],
      ['force as a string', { force: 'true' }],
      ['a field it does not know', { branch: 'main' }],
      ['a reason that is empty', { reason: '' }],
    ])('refuses %s', async (_name, body) => {
      const res = await request(app()).post('/api/v1/repos/host/scans').set(auth).send(body);
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });

    it('passes on the service refusing a repo that is disabled', async () => {
      const { RepoDisabledError } = await import('../../src/brain/errors.js');
      const res = await request(
        app({ enqueueScan: () => Promise.reject(new RepoDisabledError('host')) }),
      )
        .post('/api/v1/repos/host/scans')
        .set(auth)
        .send({});
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: 'REPO_DISABLED' } });
    });
  });
});
