import { Writable } from 'node:stream';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, type AuditEntry } from '../../src/audit/audit-log.js';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { parseGitHubRepoUrl } from '../../src/hosts/github/url.js';
import { GitHosts } from '../../src/hosts/registry.js';
import type { GitHostAdapter, RepoRef } from '../../src/hosts/types.js';
import { ScanJobs, type ScanKey } from '../../src/jobs/scan-jobs.js';
import { AppError } from '../../src/lib/errors.js';
import { createLogger } from '../../src/lib/logger.js';
import {
  createAdminService,
  type AdminContext,
  type AdminService,
} from '../../src/services/admin.js';
import { ADMIN_TOKEN_ACTOR } from '../../src/api/middleware/access.js';
import { ReviewRuns, type ReviewKey } from '../../src/review/runs.js';
import { createRegistryService } from '../../src/services/registry.js';
import { emptyDatabase } from '../helpers/mongo.js';
import { mfeHost, scanFiles } from '../helpers/scan.js';
import { loadBlocks } from '../../src/review/recommended-prompts/library.js';
import { createRecommendedPrompts } from '../../src/review/recommended-prompts/service.js';
import { markerOf } from '../../src/review/recommended-prompts/assemble.js';
import type { fetchText } from '../../src/git/fetch-text.js';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const ctx: AdminContext = {
  actor: ADMIN_TOKEN_ACTOR,
  requestId: 'req-1',
  ip: '10.0.0.7',
  reason: 'onboarding',
};
const HOST = {
  repoId: 'host',
  gitUrl: 'https://github.com/acme/host.git',
  trackedBranch: 'main',
};

describe('admin service', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let jobs: ScanJobs;
  let audit: AuditLog;
  let admin: AdminService;
  let heads: Record<string, string>;
  let headLookups: string[];
  let enqueued: { key: ScanKey; force: boolean }[];
  let queueFails: AppError | undefined;
  let logged: string[];
  let queuedReviews: { key: ReviewKey; rerun: number | undefined }[];

  const adapter: GitHostAdapter = {
    id: 'github',
    // The real rule, so a URL that is not https://github.com/<owner>/<repo> is refused as it would be.
    assertRepoUrl: (url) => {
      parseGitHubRepoUrl(url, 'github.com');
    },
    cloneAccess: () => Promise.reject(new Error('the admin service never clones')),
    headOf: (repo: RepoRef) => {
      headLookups.push(repo.repoId);
      const head = heads[repo.repoId];
      return head === undefined
        ? Promise.reject(new AppError('GITHUB_API_UNAVAILABLE', 'GitHub is down', 502))
        : Promise.resolve(head);
    },
  };

  const build = (over: { audit?: AuditLog } = {}): AdminService =>
    createAdminService({
      store: () => Promise.resolve(store),
      registry: createRegistryService(() => Promise.resolve(store), {
        policy: { allowedGitHosts: ['github.com'] },
        hosts: new GitHosts([adapter]),
      }),
      hosts: new GitHosts([adapter]),
      queue: {
        enqueue: async (key, options) => {
          if (queueFails !== undefined) throw queueFails;
          enqueued.push({ key, force: options?.force === true });
          return jobs.register(key, { reset: options?.force === true });
        },
      },
      audit: over.audit ?? audit,
      jobs,
      reviews: new ReviewRuns(db),
      reviewQueue: {
        enqueue: (key, rerun) => Promise.resolve(void queuedReviews.push({ key, rerun })),
      },
      logger: createLogger(
        'error',
        new Writable({
          write(chunk: Buffer, _enc: string, done: () => void) {
            logged.push(chunk.toString());
            done();
          },
        }),
      ),
    });

  const entries = async (): Promise<AuditEntry[]> =>
    (await audit.list({}, { limit: 50 })).items.reverse();

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('admin-service');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    jobs = new ScanJobs(db);
    audit = new AuditLog(db);
    heads = { host: sha(1) };
    headLookups = [];
    enqueued = [];
    queueFails = undefined;
    logged = [];
    queuedReviews = [];
    admin = build();
  });

  describe('createRepo', () => {
    it('registers the repo, answers as the catalogue shows it, and records who did it', async () => {
      const repo = await admin.createRepo(
        { ...HOST, reviewPromptUrl: 'https://example.com/prompt.md' },
        ctx,
      );
      expect(repo).toMatchObject({
        repoId: 'host',
        host: 'github',
        gitUrl: HOST.gitUrl,
        trackedBranch: 'main',
        enabled: true,
        reviewPromptUrl: 'https://example.com/prompt.md',
        brain: { state: 'unscanned', version: null },
      });
      expect(await store.getRepo('host')).toMatchObject({ gitUrl: HOST.gitUrl, enabled: true });

      const [entry, ...rest] = await entries();
      expect(rest).toEqual([]);
      expect(entry).toMatchObject({
        actor: 'admin-token',
        action: 'repo.create',
        target: { type: 'repo', id: 'host' },
        reason: 'onboarding',
        requestId: 'req-1',
        ip: '10.0.0.7',
        outcome: 'succeeded',
        details: {
          after: {
            host: 'github',
            gitUrl: HOST.gitUrl,
            trackedBranch: 'main',
            reviewPromptUrl: 'https://example.com/prompt.md',
          },
        },
      });
      expect(entry?.finishedAt).toBeInstanceOf(Date);
    });

    it('refuses a repo that exists, leaves it as it was, and records the refusal', async () => {
      await admin.createRepo(HOST, ctx);
      await expect(
        admin.createRepo({ ...HOST, gitUrl: 'https://github.com/acme/other.git' }, ctx),
      ).rejects.toMatchObject({ code: 'REPO_EXISTS', status: 409 });
      expect((await store.getRepo('host'))?.gitUrl).toBe(HOST.gitUrl);
      const log = await entries();
      expect(log.map((e) => [e.action, e.outcome])).toEqual([
        ['repo.create', 'succeeded'],
        ['repo.create', 'failed'],
      ]);
      expect(log[1]?.error).toEqual({ code: 'REPO_EXISTS' });
    });

    it('lets only one of several racing registrations win', async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, () => admin.createRepo(HOST, ctx)),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const failures = results.filter((r) => r.status === 'rejected');
      expect(failures).toHaveLength(5);
      for (const f of failures) expect(f.reason).toMatchObject({ code: 'REPO_EXISTS' });
      expect(await db.collection('repos').countDocuments({ repoId: 'host' })).toBe(1);
    });

    it.each([
      [
        'a host that is not allowed',
        { gitUrl: 'https://evil.example/acme/host.git' },
        'GIT_URL_REJECTED',
      ],
      [
        'credentials in the URL',
        { gitUrl: 'https://user:pw@github.com/acme/host.git' },
        'GIT_URL_REJECTED',
      ],
      [
        'a URL that is not a repo path',
        { gitUrl: 'https://github.com/acme' },
        'GIT_REPO_URL_UNSUPPORTED',
      ],
      [
        'a branch git would read as an option',
        { trackedBranch: '--upload-pack=x' },
        'GIT_URL_REJECTED',
      ],
      [
        'a review prompt on a private network',
        { reviewPromptUrl: 'https://10.0.0.5/p.md' },
        'PROMPT_URL_REJECTED',
      ],
      [
        'a review prompt that is not https',
        { reviewPromptUrl: 'http://example.com/p.md' },
        'PROMPT_URL_REJECTED',
      ],
      ['a host with no adapter', { host: 'gitlab' }, 'VALIDATION_FAILED'],
      ['a repo id that is not safe', { repoId: '../etc' }, 'VALIDATION_FAILED'],
    ])(
      'refuses %s, stores nothing and records the attempt as failed',
      async (_name, over, code) => {
        await expect(admin.createRepo({ ...HOST, ...over }, ctx)).rejects.toMatchObject({ code });
        expect(await db.collection('repos').countDocuments()).toBe(0);
        const [entry] = await entries();
        expect(entry).toMatchObject({ action: 'repo.create', outcome: 'failed', error: { code } });
      },
    );

    it('does not run the change when its audit entry cannot be written', async () => {
      const broken = new AuditLog(db);
      broken.start = () => Promise.reject(new Error('audit database down'));
      await expect(build({ audit: broken }).createRepo(HOST, ctx)).rejects.toThrow(
        'audit database down',
      );
      expect(await db.collection('repos').countDocuments()).toBe(0);
    });

    it('reports a change that happened even when its audit entry cannot be settled, and says so in the log', async () => {
      const flaky = new AuditLog(db);
      flaky.finish = () => Promise.reject(new Error('audit database down'));
      await expect(build({ audit: flaky }).createRepo(HOST, ctx)).resolves.toMatchObject({
        repoId: 'host',
      });
      expect(await store.getRepo('host')).toBeDefined();
      expect((await entries())[0]?.outcome).toBe('started');
      expect(logged.join('')).toContain('audit entry could not be settled');
    });

    it('leaves out what was not given', async () => {
      await admin.createRepo(HOST, { actor: ADMIN_TOKEN_ACTOR, requestId: 'r' });
      const [entry] = await entries();
      expect(entry?.reason).toBeUndefined();
      expect(entry?.ip).toBeUndefined();
      expect(entry?.details).toEqual({
        after: { host: 'github', gitUrl: HOST.gitUrl, trackedBranch: 'main' },
      });
    });
  });

  describe('updateRepo', () => {
    beforeEach(async () => {
      await admin.createRepo({ ...HOST, reviewPromptUrl: 'https://example.com/prompt.md' }, ctx);
    });

    it('changes only what was given and records the old and new values', async () => {
      const before = await store.getRepo('host');
      const repo = await admin.updateRepo(
        'host',
        { trackedBranch: 'develop', enabled: false },
        ctx,
      );
      expect(repo).toMatchObject({
        trackedBranch: 'develop',
        enabled: false,
        gitUrl: HOST.gitUrl,
        host: 'github',
        reviewPromptUrl: 'https://example.com/prompt.md',
      });
      const after = await store.getRepo('host');
      expect(after?.createdAt).toEqual(before?.createdAt);
      expect(after?.updatedAt.getTime()).toBeGreaterThanOrEqual(before?.updatedAt.getTime() ?? 0);
      const update = (await entries()).find((e) => e.action === 'repo.update');
      expect(update).toMatchObject({
        outcome: 'succeeded',
        target: { type: 'repo', id: 'host' },
        reason: 'onboarding',
        details: {
          changes: {
            trackedBranch: { from: 'main', to: 'develop' },
            enabled: { from: true, to: false },
          },
        },
      });
      expect(update?.details?.changes).not.toHaveProperty('gitUrl');
    });

    it('records the old and new local-only setting, and the summary shows it', async () => {
      expect((await admin.updateRepo('host', { localOnly: true }, ctx)).localOnly).toBe(true);
      expect((await store.getRepo('host'))?.localOnly).toBe(true);
      const update = (await entries()).find((e) => e.action === 'repo.update');
      expect(update?.details).toEqual({ changes: { localOnly: { from: false, to: true } } });
      expect((await admin.updateRepo('host', { localOnly: false }, ctx)).localOnly).toBe(false);
    });

    it('moves a repo to another URL on the same host', async () => {
      const repo = await admin.updateRepo(
        'host',
        { gitUrl: 'https://github.com/acme/host-renamed.git' },
        ctx,
      );
      expect(repo.gitUrl).toBe('https://github.com/acme/host-renamed.git');
    });

    it('removes the review prompt with null and sets a new one with a URL', async () => {
      expect(
        (await admin.updateRepo('host', { reviewPromptUrl: null }, ctx)).reviewPromptUrl,
      ).toBeNull();
      expect((await store.getRepo('host'))?.reviewPromptUrl).toBeUndefined();
      expect(
        (await admin.updateRepo('host', { reviewPromptUrl: 'https://example.com/new.md' }, ctx))
          .reviewPromptUrl,
      ).toBe('https://example.com/new.md');
      const changes = (await entries())
        .filter((e) => e.action === 'repo.update')
        .map((e) => e.details?.changes);
      expect(changes[0]).toEqual({
        reviewPromptUrl: { from: 'https://example.com/prompt.md', to: null },
      });
      expect(changes[1]).toEqual({
        reviewPromptUrl: { from: null, to: 'https://example.com/new.md' },
      });
    });

    it('switches a repo off and on again', async () => {
      await admin.updateRepo('host', { enabled: false }, ctx);
      expect((await store.getRepo('host'))?.enabled).toBe(false);
      await admin.updateRepo('host', { enabled: true }, ctx);
      expect((await store.getRepo('host'))?.enabled).toBe(true);
    });

    it.each([
      [
        'a URL on a host that is not allowed',
        { gitUrl: 'https://evil.example/a/b.git' },
        'GIT_URL_REJECTED',
      ],
      [
        'a URL that is not a repo path',
        { gitUrl: 'https://github.com/acme' },
        'GIT_REPO_URL_UNSUPPORTED',
      ],
      ['a branch git would read as an option', { trackedBranch: '-x' }, 'GIT_URL_REJECTED'],
      [
        'a prompt on a private network',
        { reviewPromptUrl: 'https://192.168.1.1/p.md' },
        'PROMPT_URL_REJECTED',
      ],
      ['nothing to change', {}, 'VALIDATION_FAILED'],
    ])(
      'refuses %s, changes nothing and records the attempt as failed',
      async (_name, patch, code) => {
        const before = await store.getRepo('host');
        await expect(admin.updateRepo('host', patch, ctx)).rejects.toMatchObject({ code });
        expect(await store.getRepo('host')).toEqual(before);
        const failed = (await entries()).filter((e) => e.action === 'repo.update');
        expect(failed).toHaveLength(1);
        expect(failed[0]).toMatchObject({ outcome: 'failed', error: { code } });
      },
    );

    it('does not apply a patch partly: one bad field means none change', async () => {
      const before = await store.getRepo('host');
      await expect(
        admin.updateRepo('host', { enabled: false, trackedBranch: '--bad' }, ctx),
      ).rejects.toBeDefined();
      expect(await store.getRepo('host')).toEqual(before);
    });

    it('says a repo that is not registered is not found, without an audit entry', async () => {
      await expect(admin.updateRepo('ghost', { enabled: false }, ctx)).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
        status: 404,
      });
      expect((await entries()).filter((e) => e.action === 'repo.update')).toEqual([]);
    });
  });

  describe('enqueueScan', () => {
    beforeEach(async () => {
      await admin.createRepo(HOST, ctx);
    });
    const scans = async () => (await entries()).filter((e) => e.action === 'scan.enqueue');

    it('queues an incremental scan of the head of the tracked branch and records the commit', async () => {
      const result = await admin.enqueueScan('host', { type: 'incremental', force: false }, ctx);
      expect(result.accepted).toBe(true);
      expect(result.scan).toMatchObject({
        repoId: 'host',
        sha: sha(1),
        type: 'incremental',
        status: 'queued',
      });
      expect(enqueued).toEqual([
        { key: { repoId: 'host', sha: sha(1), type: 'incremental' }, force: false },
      ]);
      expect(headLookups).toEqual(['host']);
      expect((await scans())[0]).toMatchObject({
        target: { type: 'repo', id: 'host' },
        outcome: 'succeeded',
        reason: 'onboarding',
        details: { sha: sha(1), type: 'incremental', force: false },
      });
    });

    it('scans the commit it is given without asking the host', async () => {
      const result = await admin.enqueueScan(
        'host',
        { sha: sha(9), type: 'full', force: false },
        ctx,
      );
      expect(result.scan).toMatchObject({ sha: sha(9), type: 'full' });
      expect(headLookups).toEqual([]);
    });

    it('does not queue a scan that is already queued or done again, and says so', async () => {
      await admin.enqueueScan('host', { type: 'full', force: false }, ctx);
      const key = { repoId: 'host', sha: sha(1), type: 'full' as const };
      await jobs.markRunning(key, 1);
      const running = await admin.enqueueScan('host', { type: 'full', force: false }, ctx);
      expect(running.accepted).toBe(false);
      expect(running.scan.status).toBe('running');
      await jobs.markSucceeded(key, { version: 1 });
      const done = await admin.enqueueScan('host', { type: 'full', force: false }, ctx);
      expect(done).toMatchObject({ accepted: false, scan: { status: 'succeeded' } });
    });

    it('runs a finished or dead scan again when forced', async () => {
      const key = { repoId: 'host', sha: sha(1), type: 'full' as const };
      await jobs.register(key);
      await jobs.markFailed(key, { code: 'X', message: 'x' }, { final: true, attempts: 1 });
      const retried = await admin.enqueueScan('host', { type: 'full', force: true }, ctx);
      expect(retried).toMatchObject({ accepted: true, scan: { status: 'queued', attempts: 0 } });
      expect(enqueued.at(-1)).toEqual({ key, force: true });
      expect((await scans()).at(-1)?.details).toMatchObject({ force: true });
    });

    it('refuses a repo that is not registered or is disabled, without an audit entry', async () => {
      await expect(
        admin.enqueueScan('ghost', { type: 'full', force: false }, ctx),
      ).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
      await admin.updateRepo('host', { enabled: false }, ctx);
      await expect(
        admin.enqueueScan('host', { type: 'full', force: false }, ctx),
      ).rejects.toMatchObject({ code: 'REPO_DISABLED', status: 409 });
      expect(await scans()).toEqual([]);
      expect(enqueued).toEqual([]);
    });

    it('needs a commit for a repo whose host cannot look up a branch head', async () => {
      await store.registerRepo({
        repoId: 'dev',
        gitUrl: '/srv/dev',
        trackedBranch: 'main',
        host: 'local',
      });
      await expect(
        admin.enqueueScan('dev', { type: 'full', force: false }, ctx),
      ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      await expect(
        admin.enqueueScan('dev', { sha: sha(3), type: 'full', force: false }, ctx),
      ).resolves.toMatchObject({ accepted: true });
    });

    it('passes on a failure to look up the head, queueing and recording nothing', async () => {
      delete heads.host;
      await expect(
        admin.enqueueScan('host', { type: 'full', force: false }, ctx),
      ).rejects.toMatchObject({ code: 'GITHUB_API_UNAVAILABLE' });
      expect(enqueued).toEqual([]);
      expect(await scans()).toEqual([]);
    });

    it('records a queue that fails as a failed attempt', async () => {
      queueFails = new AppError('QUEUE_DOWN', 'redis down', 503);
      await expect(
        admin.enqueueScan('host', { type: 'full', force: false }, ctx),
      ).rejects.toMatchObject({ code: 'QUEUE_DOWN' });
      expect((await scans())[0]).toMatchObject({
        outcome: 'failed',
        error: { code: 'QUEUE_DOWN' },
      });
    });

    it('records an error that is not ours as INTERNAL_ERROR, never its message', async () => {
      queueFails = new Error('connect ECONNREFUSED 10.1.2.3:6379') as AppError;
      await expect(admin.enqueueScan('host', { type: 'full', force: false }, ctx)).rejects.toThrow(
        'ECONNREFUSED',
      );
      const [entry] = await scans();
      expect(entry?.error).toEqual({ code: 'INTERNAL_ERROR' });
      expect(JSON.stringify(entry)).not.toContain('ECONNREFUSED');
    });
  });
  describe('running a review again', () => {
    const runs = () => new ReviewRuns(db);
    const key = { repo: 'host', pr: 7, headSha: sha(9) };
    const finish = async (k: ReviewKey) => {
      await runs().claim(k);
      await runs().advance(k, 'running');
      await runs().advance(k, 'succeeded', { delta: { changed: [], addedUses: [] } });
    };

    it('puts a finished review back on the queue and records who did it', async () => {
      await admin.createRepo(HOST, ctx);
      await finish(key);

      expect(await admin.rerunReview(key, ctx)).toEqual({ ...key, status: 'pending', reruns: 1 });

      expect((await runs().get(key))?.status).toBe('pending');
      expect(queuedReviews).toEqual([{ key, rerun: 1 }]);
      expect((await entries()).filter((e) => e.action === 'review.rerun')).toMatchObject([
        {
          actor: 'admin-token',
          target: { type: 'review', id: 'host#7' },
          details: { headSha: key.headSha },
          outcome: 'succeeded',
        },
      ]);
    });

    it('refuses a review that is still running, and queues nothing', async () => {
      await admin.createRepo(HOST, ctx);
      await runs().claim(key);
      await expect(admin.rerunReview(key, ctx)).rejects.toMatchObject({
        code: 'REVIEW_NOT_RERUNNABLE',
      });
      expect(queuedReviews).toEqual([]);
      expect((await entries()).filter((e) => e.action === 'review.rerun')).toMatchObject([
        { outcome: 'failed' },
      ]);
    });

    it('refuses an older head once a newer one exists', async () => {
      await admin.createRepo(HOST, ctx);
      await finish(key);
      await runs().claim({ ...key, headSha: sha(10) });
      await expect(admin.rerunReview(key, ctx)).rejects.toMatchObject({
        code: 'REVIEW_NOT_RERUNNABLE',
      });
    });

    it('answers not found for a review that does not exist, or whose repo is deleted', async () => {
      await admin.createRepo(HOST, ctx);
      await expect(admin.rerunReview(key, ctx)).rejects.toMatchObject({ code: 'REVIEW_NOT_FOUND' });
      await finish(key);
      await admin.deleteRepo('host', ctx);
      await expect(admin.rerunReview(key, ctx)).rejects.toMatchObject({ code: 'REVIEW_NOT_FOUND' });
      expect(queuedReviews).toEqual([]);
    });
  });

  describe('checking a review prompt', () => {
    const PATH_URL = 'https://github.com/acme/host/blob/main/.github/review-prompt.md';
    let files: Map<string, string>;
    let fetched: string[];
    let external: string | undefined;
    let checker: AdminService;

    beforeEach(async () => {
      files = new Map();
      fetched = [];
      external = undefined;
      const reading: GitHostAdapter = {
        ...adapter,
        // The file as a commit holds it: a review reads the tracked branch's head, nothing else.
        readFile: (_repo, path, commit) => Promise.resolve(files.get(`${commit}:${path}`)),
      };
      const fetchPrompt = ((url: string) => {
        fetched.push(url);
        return external === undefined
          ? Promise.reject(new Error('no network in this test'))
          : Promise.resolve({ text: external });
      }) as unknown as typeof fetchText;
      checker = createAdminService({
        store: () => Promise.resolve(store),
        registry: createRegistryService(() => Promise.resolve(store), {
          policy: { allowedGitHosts: ['github.com'] },
          hosts: new GitHosts([reading]),
        }),
        hosts: new GitHosts([reading]),
        queue: { enqueue: (key) => jobs.register(key, {}) },
        audit,
        logger: createLogger('silent'),
        jobs,
        reviews: new ReviewRuns(db),
        reviewQueue: { enqueue: () => Promise.resolve() },
        policy: { allowedGitHosts: ['github.com'] },
        fetchPrompt,
        recommendedPrompts: createRecommendedPrompts(await loadBlocks()),
      });
      await checker.createRepo(HOST, ctx);
    });

    const head = () => heads.host ?? '';
    const put = (text: string, commit = head()) =>
      files.set(`${commit}:.github/review-prompt.md`, text);

    it('reads a file of the repo from the tracked branch, and says how big it is and what it was built from', async () => {
      put(`${markerOf([{ id: 'general-secrets', version: 1 }])}\n\n- Flag a thing.\n`);
      const result = await checker.checkReviewPrompt('host', PATH_URL, ctx);
      expect(result).toMatchObject({
        repoId: 'host',
        url: PATH_URL,
        state: 'readable',
        source: 'repo',
        marker: { kind: 'recommended', blocks: [{ id: 'general-secrets', version: 1 }] },
      });
      expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(result.bytes).toBeGreaterThan(20);
      // It saves nothing: the repo still has no prompt.
      expect((await store.getRepo('host'))?.reviewPromptUrl).toBeUndefined();
    });

    it('says when the text is exactly what the hub recommends, and when it was edited or written by hand', async () => {
      const { profile, result: scanned } = await scanFiles('host', mfeHost(['Button']));
      await store.saveVersion({
        repoId: 'host',
        commitSha: sha(5),
        stack: profile,
        result: scanned,
      });
      const { recommendedPrompts } = {
        recommendedPrompts: createRecommendedPrompts(await loadBlocks()),
      };
      const text =
        (await store.getRepo('host'))?.stack === undefined
          ? ''
          : (recommendedPrompts.answer((await store.getRepo('host')) as never).build?.text ?? '');
      expect(text).not.toBe('');

      put(`${text}\n`);
      expect(await checker.checkReviewPrompt('host', PATH_URL, ctx)).toMatchObject({
        matchesRecommended: true,
      });
      put(`${text}\n- Flag something of ours.\n`);
      expect(await checker.checkReviewPrompt('host', PATH_URL, ctx)).toMatchObject({
        matchesRecommended: false,
      });
      put('Review the code against our rules.\n');
      expect(await checker.checkReviewPrompt('host', PATH_URL, ctx)).toMatchObject({
        state: 'readable',
        marker: { kind: 'none' },
        matchesRecommended: false,
      });
      // A first line that is no marker the hub wrote counts as written by hand.
      put('<!-- cross-repo-ai-review recommended-prompt: generated -->\n- Flag a thing.\n');
      expect(await checker.checkReviewPrompt('host', PATH_URL, ctx)).toMatchObject({
        marker: { kind: 'none' },
      });
    });

    it('does not find a file that exists only on another commit, such as a pull request branch', async () => {
      put('- Flag a thing.\n', sha(99));
      expect(await checker.checkReviewPrompt('host', PATH_URL, ctx)).toEqual({
        repoId: 'host',
        url: PATH_URL,
        state: 'unreadable',
        reason: 'The review prompt was not found on the tracked branch',
      });
      // The branch named in the address is not what is read either.
      put('- Flag a thing.\n');
      const other = PATH_URL.replace('/main/', '/some-pr-branch/');
      expect(await checker.checkReviewPrompt('host', other, ctx)).toMatchObject({
        state: 'readable',
        source: 'repo',
      });
    });

    it.each([
      ['empty', ' \n', 'The review prompt is empty'],
      ['too large', 'x'.repeat(70 * 1024), 'The review prompt is larger than 64 KiB'],
    ])('says a file that is %s cannot be used', async (_what, text, reason) => {
      put(text);
      expect(await checker.checkReviewPrompt('host', PATH_URL, ctx)).toMatchObject({
        state: 'unreadable',
        reason,
      });
    });

    it('reads any other https address through the fetcher, and refuses what the policy refuses', async () => {
      external = '- Flag a thing.\n';
      expect(
        await checker.checkReviewPrompt('host', 'https://example.com/p.md', ctx),
      ).toMatchObject({
        state: 'readable',
        source: 'external',
      });
      expect(fetched).toEqual(['https://example.com/p.md']);
    });

    it.each([
      'http://example.com/p.md',
      'https://10.0.0.5/p.md',
      'https://localhost/p.md',
      'not an address',
    ])('refuses %s with a reason, without a request', async (url) => {
      // The real fetcher, so the real policy answers.
      const real = createAdminService({
        store: () => Promise.resolve(store),
        registry: createRegistryService(() => Promise.resolve(store), {
          policy: { allowedGitHosts: ['github.com'] },
          hosts: new GitHosts([adapter]),
        }),
        hosts: new GitHosts([adapter]),
        queue: { enqueue: (key) => jobs.register(key, {}) },
        audit,
        logger: createLogger('silent'),
        jobs,
        reviews: new ReviewRuns(db),
        reviewQueue: { enqueue: () => Promise.resolve() },
        policy: { allowedGitHosts: ['github.com'] },
      });
      const result = await real.checkReviewPrompt('host', url, ctx);
      expect(result.state).toBe('unreadable');
      expect(result.reason).toEqual(expect.any(String));
    });

    it('records the attempt without the text, and without a query string, and answers for an unknown repo', async () => {
      put('SECRET-TEXT-OF-THE-PROMPT\n');
      await checker.checkReviewPrompt('host', `${PATH_URL}?token=abc123`, ctx);
      const [entry] = (await entries()).filter((e) => e.action === 'repo.review-prompt-check');
      expect(entry).toMatchObject({
        actor: 'admin-token',
        target: { type: 'repo', id: 'host' },
        outcome: 'succeeded',
        details: { url: PATH_URL },
      });
      const text = JSON.stringify(entry);
      expect(text).not.toContain('SECRET-TEXT');
      expect(text).not.toContain('abc123');
      await expect(checker.checkReviewPrompt('nope', PATH_URL, ctx)).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
      });
    });
  });

  describe('deleting a repo', () => {
    const reviews = () => new ReviewRuns(db);
    const key = { repo: 'host', pr: 7, headSha: sha(9) };

    it('hides the repo and stops its open reviews, and records who did it', async () => {
      await admin.createRepo(HOST, ctx);
      await reviews().claim(key);

      const deleted = await admin.deleteRepo('host', ctx);
      expect(deleted.deletedAt).toEqual(expect.any(String));
      expect(
        new Date(deleted.purgeAt ?? '').getTime() - new Date(deleted.deletedAt ?? '').getTime(),
      ).toBe(15 * 86_400_000);
      expect(await store.getRepo('host')).toBeUndefined();
      expect((await reviews().get(key))?.status).toBe('cancelled');
      await expect(admin.deleteRepo('host', ctx)).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
      await expect(
        admin.enqueueScan('host', { type: 'full', force: false }, ctx),
      ).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
      await expect(admin.createRepo(HOST, ctx)).rejects.toMatchObject({ code: 'REPO_DELETED' });

      const log = await entries();
      expect(log.filter((e) => e.action === 'repo.delete')).toMatchObject([
        { actor: 'admin-token', target: { type: 'repo', id: 'host' }, outcome: 'succeeded' },
      ]);
    });

    it('restores it, and refuses to restore or remove a repo that is not deleted', async () => {
      await admin.createRepo(HOST, ctx);
      await expect(admin.restoreRepo('host', ctx)).rejects.toMatchObject({
        code: 'REPO_NOT_DELETED',
      });
      await expect(admin.purgeRepo('host', ctx)).rejects.toMatchObject({
        code: 'REPO_NOT_DELETED',
      });
      await admin.deleteRepo('host', ctx);
      const restored = await admin.restoreRepo('host', ctx);
      expect(restored).toMatchObject({ repoId: 'host', deletedAt: null, purgeAt: null });
      expect((await store.getRepo('host'))?.repoId).toBe('host');
      await expect(admin.restoreRepo('nope', ctx)).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
      });
    });

    it('removes it for good, with its scans and reviews, unless a scan is running', async () => {
      await admin.createRepo(HOST, ctx);
      await reviews().claim(key);
      await jobs.register({ repoId: 'host', sha: sha(1), type: 'full' });
      await admin.deleteRepo('host', ctx);

      await jobs.markRunning({ repoId: 'host', sha: sha(1), type: 'full' }, 1);
      await expect(admin.purgeRepo('host', ctx)).rejects.toMatchObject({ code: 'REPO_BUSY' });
      expect(await store.getRepo('host', { includeDeleted: true })).toBeDefined();

      await jobs.markFailed(
        { repoId: 'host', sha: sha(1), type: 'full' },
        { code: 'X', message: 'x' },
        { final: true, attempts: 1 },
      );
      await admin.purgeRepo('host', ctx);
      expect(await store.getRepo('host', { includeDeleted: true })).toBeUndefined();
      expect(await db.collection('scan_jobs').countDocuments({ repoId: 'host' })).toBe(0);
      expect(await reviews().get(key)).toBeUndefined();
      const log = await entries();
      expect(log.filter((e) => e.action === 'repo.purge').map((e) => e.outcome)).toEqual([
        'failed',
        'succeeded',
      ]);
    });
  });
});
