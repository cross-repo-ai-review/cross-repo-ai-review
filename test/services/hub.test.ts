import { reviewDetailSchema } from '../../src/services/hub-views.js';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { ScanJobs, type ScanKey } from '../../src/jobs/scan-jobs.js';
import { encodeCursor, InvalidCursorError } from '../../src/lib/cursor.js';
import { agentFindingSchema } from '../../src/review/findings.js';
import { Findings } from '../../src/review/findings-store.js';
import { ReviewRuns } from '../../src/review/runs.js';
import { loadBlocks } from '../../src/review/recommended-prompts/library.js';
import { createRecommendedPrompts } from '../../src/review/recommended-prompts/service.js';
import {
  createHubService,
  RepoNotRegisteredError,
  type HubService,
} from '../../src/services/hub.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const T0 = new Date('2026-11-01T10:00:00.000Z');
const at = (s: number) => new Date(T0.getTime() + s * 1_000);

describe('hub service', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let jobs: ScanJobs;
  let audit: AuditLog;
  let hub: HubService;

  const register = (
    repoId: string,
    over: { enabled?: boolean; host?: string; prompt?: string } = {},
  ) =>
    store.registerRepo({
      repoId,
      gitUrl: `https://github.com/acme/${repoId}.git`,
      trackedBranch: 'main',
      host: over.host ?? 'github',
      ...(over.enabled !== undefined && { enabled: over.enabled }),
      ...(over.prompt !== undefined && { reviewPromptUrl: over.prompt }),
    });

  async function scan(
    repoId: string,
    files: Record<string, string>,
    commit: number,
    makeCurrent = true,
  ) {
    const { profile, result } = await scanFiles(repoId, files);
    await store.saveVersion(
      { repoId, commitSha: sha(commit), stack: profile, result, scannedAt: at(commit) },
      { makeCurrent },
    );
  }

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('hub');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    jobs = new ScanJobs(db);
    audit = new AuditLog(db);
    hub = createHubService({
      store: () => Promise.resolve(store),
      jobs,
      audit,
      reviews: new ReviewRuns(db),
      findings: new Findings(db),
    });
  });

  /** host (2 versions), cart (uses host), catalog (never scanned), plus a disabled local one. */
  async function world() {
    await register('host', { prompt: 'https://example.com/prompt.md' });
    await register('cart');
    await register('catalog');
    await register('old', { enabled: false, host: 'local' });
    await scan('host', mfeHost(['Button']), 1);
    await scan('host', mfeHost(['Button', 'Card']), 2);
    await scan('cart', mfeRemote('cart', ['Button'], true), 3);
    await store.requestIndexUpdate();
  }

  describe('listRepos', () => {
    it('lists every registered repo of every host by id, with where its brain stands', async () => {
      await world();
      const { items, nextCursor } = await hub.listRepos({ limit: 10 });
      expect(nextCursor).toBeNull();
      expect(items.map((r) => r.repoId)).toEqual(['cart', 'catalog', 'host', 'old']);
      const byId = Object.fromEntries(items.map((r) => [r.repoId, r]));
      expect(byId.host).toMatchObject({
        host: 'github',
        gitUrl: 'https://github.com/acme/host.git',
        trackedBranch: 'main',
        enabled: true,
        localOnly: false,
        reviewPromptUrl: 'https://example.com/prompt.md',
        brain: { state: 'fresh', version: 2, commitSha: sha(2) },
      });
      expect(byId.cart).toMatchObject({
        reviewPromptUrl: null,
        brain: { version: 1, commitSha: sha(3) },
      });
      expect(byId.catalog?.brain).toEqual({
        state: 'unscanned',
        version: null,
        commitSha: null,
        updatedAt: null,
      });
      expect(byId.old).toMatchObject({ enabled: false, host: 'local' });
    });

    it('pages by repo id without gaps or repeats', async () => {
      await world();
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await hub.listRepos({ limit: 3, ...(cursor !== undefined && { cursor }) });
        seen.push(...page.items.map((r) => r.repoId));
        cursor = page.nextCursor ?? undefined;
        pages += 1;
      } while (cursor !== undefined);
      expect(seen).toEqual(['cart', 'catalog', 'host', 'old']);
      expect(pages).toBe(2);
      expect((await hub.listRepos({ limit: 4 })).nextCursor).toBeNull();
    });

    it('says how many repos there are across all pages', async () => {
      await world();
      const page = await hub.listRepos({ limit: 2 });
      expect(page.items).toHaveLength(2);
      expect(page.total).toBe(4);
    });

    it('finds repos by part of the id or the clone URL, ignoring case', async () => {
      await world();
      expect((await hub.listRepos({ limit: 10, q: 'CAT' })).items.map((r) => r.repoId)).toEqual([
        'catalog',
      ]);
      const byUrl = await hub.listRepos({ limit: 10, q: 'acme/host' });
      expect(byUrl.items.map((r) => r.repoId)).toEqual(['host']);
      expect(byUrl.total).toBe(1);
    });

    it('treats what was typed as text, never as a pattern', async () => {
      await world();
      expect((await hub.listRepos({ limit: 10, q: '.*' })).total).toBe(0);
    });

    it('sorts either way, by id or by whether the repo is switched on', async () => {
      await world();
      const ids = async (query: Parameters<typeof hub.listRepos>[0]) =>
        (await hub.listRepos(query)).items.map((r) => r.repoId);
      expect(await ids({ limit: 10, order: 'desc' })).toEqual(['old', 'host', 'catalog', 'cart']);
      expect(await ids({ limit: 10, sort: 'status', order: 'asc' })).toEqual([
        'old',
        'cart',
        'catalog',
        'host',
      ]);
    });

    it('pages a sorted, searched list with no gap and no repeat', async () => {
      await world();
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await hub.listRepos({
          limit: 1,
          order: 'desc',
          ...(cursor !== undefined && { cursor }),
        });
        seen.push(...page.items.map((r) => r.repoId));
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      expect(seen).toEqual(['old', 'host', 'catalog', 'cart']);
    });

    it('is empty when nothing is registered, and refuses a cursor it did not make', async () => {
      expect(await hub.listRepos({ limit: 10 })).toEqual({ items: [], nextCursor: null, total: 0 });
      await expect(hub.listRepos({ limit: 10, cursor: 'nonsense' })).rejects.toThrow(
        InvalidCursorError,
      );
    });

    it('shows a repo whose first scan is running as updating without a version', async () => {
      await register('host');
      await db.collection('brains').insertOne({
        schemaVersion: 1,
        repoId: 'host',
        currentVersion: 0,
        commitSha: null,
        state: 'updating',
        lockOwner: 'w1',
        lockExpiresAt: at(100),
        targetSha: sha(9),
        createdAt: at(0),
        updatedAt: at(1),
      });
      expect((await hub.listRepos({ limit: 10 })).items[0]?.brain).toMatchObject({
        state: 'updating',
        version: null,
        commitSha: null,
      });
    });
  });

  describe('the recommended review prompt', () => {
    let withBlocks: HubService;
    beforeEach(async () => {
      withBlocks = createHubService({
        store: () => Promise.resolve(store),
        jobs,
        audit,
        reviews: new ReviewRuns(db),
        findings: new Findings(db),
        recommendedPrompts: createRecommendedPrompts(await loadBlocks()),
      });
    });

    it('is offered for a scanned repo with no prompt, and for no other', async () => {
      await world();
      const { items } = await withBlocks.listRepos({ limit: 10 });
      const offered = Object.fromEntries(items.map((r) => [r.repoId, r.recommendedPrompt]));
      // host has a prompt, catalog was never scanned, old was never scanned; cart is scanned with none.
      expect(offered).toEqual({ cart: true, catalog: false, host: false, old: false });
      expect((await withBlocks.getRepo('cart')).recommendedPrompt).toBe(true);
      expect((await withBlocks.getRepo('host')).recommendedPrompt).toBe(false);
      // A hub started without the library offers nothing.
      expect((await hub.getRepo('cart')).recommendedPrompt).toBe(false);
    });

    it('builds the prompt for the repo’s stack, with where it came from and where to put it', async () => {
      await world();
      const answer = await withBlocks.getRecommendedPrompt('cart');
      expect(answer.state).toBe('available');
      expect(answer.repoId).toBe('cart');
      const build = answer.build;
      expect(build?.source).toBe('blocks');
      expect(build?.text.split('\n')[0]).toMatch(/^<!-- cross-repo-ai-review recommended-prompt: /);
      expect(build?.blocks.map((b) => b.id)).toEqual(
        expect.arrayContaining(['react-hooks-rules', 'general-secrets']),
      );
      expect(build?.blocks.every((b) => b.sources.length > 0)).toBe(true);
      expect(build?.chars).toBe(build?.text.length);
      expect(build?.suggestedPath).toBe('.github/review-prompt.md');
      expect(build?.suggestedUrl).toBe(
        'https://github.com/acme/cart/blob/main/.github/review-prompt.md',
      );
      // The same stack, the same text, the same id.
      expect((await withBlocks.getRecommendedPrompt('cart')).build?.id).toBe(build?.id);
    });

    it('says why there is none: already set, not scanned, or a hub without blocks', async () => {
      await world();
      expect(await withBlocks.getRecommendedPrompt('host')).toEqual({
        repoId: 'host',
        state: 'already-set',
      });
      expect(await withBlocks.getRecommendedPrompt('catalog')).toEqual({
        repoId: 'catalog',
        state: 'not-scanned',
      });
      expect((await hub.getRecommendedPrompt('cart')).state).toBe('nothing-matched');
    });

    it('does not know a repo that is not registered or was deleted', async () => {
      await world();
      await expect(withBlocks.getRecommendedPrompt('nope')).rejects.toBeInstanceOf(
        RepoNotRegisteredError,
      );
      await store.softDeleteRepo('cart', at(9));
      await expect(withBlocks.getRecommendedPrompt('cart')).rejects.toBeInstanceOf(
        RepoNotRegisteredError,
      );
    });
  });

  describe('getRepo', () => {
    it('describes the current version, the stack and the latest scans', async () => {
      await world();
      for (let i = 1; i <= 12; i += 1)
        await jobs.register({ repoId: 'host', sha: sha(i), type: 'full' }, { now: at(i) });
      const repo = await hub.getRepo('host');
      expect(repo).toMatchObject({
        repoId: 'host',
        brain: { state: 'fresh', version: 2, commitSha: sha(2) },
        scannedAt: at(2).toISOString(),
      });
      const current = await store.currentVersion('host');
      expect(repo.counts).toEqual({
        exposes: current?.exposes.length,
        consumes: current?.consumes.length,
        problems: current?.problems.length,
      });
      expect(repo.counts?.exposes).toBeGreaterThan(0);
      expect(repo.stack?.packages.length).toBeGreaterThan(0);
      expect(repo.recentScans).toHaveLength(10);
      expect(repo.recentScans[0]?.sha).toBe(sha(12));
    });

    it('has no counts, time or stack for a repo never scanned, and no scans', async () => {
      await world();
      expect(await hub.getRepo('catalog')).toMatchObject({
        repoId: 'catalog',
        scannedAt: null,
        counts: null,
        stack: null,
        recentScans: [],
      });
    });

    it('shows only the scans of that repo', async () => {
      await world();
      await jobs.register({ repoId: 'cart', sha: sha(1), type: 'full' });
      await jobs.register({ repoId: 'host', sha: sha(1), type: 'full' });
      expect((await hub.getRepo('host')).recentScans.map((s) => s.repoId)).toEqual(['host']);
    });

    it('is not found for a repo that is not registered', async () => {
      await expect(hub.getRepo('ghost')).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
        status: 404,
      });
    });
  });

  describe('listVersions', () => {
    it('lists versions newest first and marks the one readers use', async () => {
      await world();
      const { items } = await hub.listVersions('host', { limit: 10 });
      expect(items.map((v) => [v.version, v.commitSha, v.current])).toEqual([
        [2, sha(2), true],
        [1, sha(1), false],
      ]);
      expect(items[0]).toMatchObject({ scannedAt: at(2).toISOString() });
      expect(items[0]?.counts.exposes).toBeGreaterThan(items[1]?.counts.exposes ?? 99);
      expect(Object.keys(items[0]?.extractorVersions ?? {}).length).toBeGreaterThan(0);
    });

    it('includes a proposed version that was never made current, not marked current', async () => {
      await world();
      await scan('host', mfeHost(['Button', 'Card', 'Tabs']), 4, false);
      const { items } = await hub.listVersions('host', { limit: 10 });
      expect(items.map((v) => [v.version, v.current])).toEqual([
        [3, false],
        [2, true],
        [1, false],
      ]);
    });

    it('pages by version without gaps or repeats', async () => {
      await world();
      await scan('host', mfeHost(['Button', 'Card', 'Tabs']), 4);
      const first = await hub.listVersions('host', { limit: 2 });
      expect(first.total).toBe(3);
      expect(first.items.map((v) => v.version)).toEqual([3, 2]);
      const second = await hub.listVersions('host', { limit: 2, cursor: first.nextCursor ?? '' });
      expect(second.items.map((v) => v.version)).toEqual([1]);
      expect(second.nextCursor).toBeNull();
    });

    it('is empty for a repo never scanned, not found for one not registered', async () => {
      await world();
      expect(await hub.listVersions('catalog', { limit: 10 })).toEqual({
        items: [],
        nextCursor: null,
        total: 0,
      });
      await expect(hub.listVersions('ghost', { limit: 10 })).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
      });
    });

    it.each([
      ['not a cursor', 'nonsense'],
      ['a version that is not a number', encodeCursor(['abc'])],
      ['version zero', encodeCursor(['0'])],
      ['a negative version', encodeCursor(['-3'])],
      ['a fractional version', encodeCursor(['1.5'])],
      ['the wrong shape', encodeCursor(['1', '2'])],
    ])('refuses a cursor that is %s', async (_name, cursor) => {
      await world();
      await expect(hub.listVersions('host', { limit: 10, cursor })).rejects.toThrow(
        InvalidCursorError,
      );
    });
  });

  describe('reviews', () => {
    const reviews = () => new ReviewRuns(db);
    const kept = () => new Findings(db);
    const key = (pr: number, head = pr) => ({ repo: 'host', pr, headSha: sha(head) });
    const finding = (over: Record<string, unknown> = {}) =>
      agentFindingSchema.parse({
        category: 'cross_repo_breaking',
        severity: 'high',
        title: 'Card removed',
        contractId: 'host:component:./ui#Card',
        provider: { repo: 'host', path: 'src/ui.jsx', line: 12 },
        consumers: [{ repo: 'cart', path: 'src/App.jsx', line: 3, verdict: 'breaks-now' }],
        reason: 'The PR removes Card and cart still uses it.',
        ...over,
      });

    /** PR 1 broke something (2 findings), PR 2 is safe, PR 3 failed, PR 4 is still running. */
    async function seed() {
      const done = async (
        pr: number,
        status: 'succeeded' | 'failed',
        fields: Parameters<ReviewRuns['advance']>[2],
        minute: number,
      ) => {
        await reviews().claim(key(pr), {
          headRef: `feat/pr-${String(pr)}`,
          baseRef: 'main',
          now: at(minute * 60),
        });
        await reviews().advance(key(pr), status, fields, at(minute * 60 + 30));
      };
      await done(
        1,
        'succeeded',
        {
          verdict: 'breaks-now',
          brainVersions: [{ repoId: 'host', version: 3 }],
          tokens: { input: 100, output: 20 },
          modelCalls: [
            {
              role: 'impact-analyser',
              prompt: 'impact-analyser@1',
              provider: 'local-ollama',
              model: 'llama',
              inputTokens: 100,
              outputTokens: 20,
              durationMs: 900,
            },
          ],
          durationMs: 4_000,
        },
        1,
      );
      await kept().saveForRun({
        key: key(1),
        brainVersions: [{ repoId: 'host', version: 3 }],
        findings: [
          finding(),
          finding({
            severity: 'low',
            title: 'Odd name',
            contractId: 'host:component:./ui#Odd',
            consumers: [
              {
                repo: 'cart',
                path: 'src/App.tsx',
                line: 9,
                verdict: 'breaks-now',
                verified: { by: 'tsc', message: "TS2322: Type 'number' is not assignable." },
              },
            ],
          }),
        ],
        verified: true,
        now: at(100),
      });
      await done(2, 'succeeded', { verdict: 'safe' }, 2);
      await done(3, 'failed', { reason: { code: 'CLONE_FAILED', message: 'Could not clone' } }, 3);
      await reviews().claim(key(4), { headRef: 'feat/pr-4', baseRef: 'main', now: at(4 * 60) });
    }

    it('lists the reviews with their state, verdict and how many findings, newest change first', async () => {
      await seed();
      const page = await hub.listReviews({ limit: 50 });
      expect(page.total).toBe(4);
      expect(page.nextCursor).toBeNull();
      expect(page.items.map((r) => [r.pr, r.status, r.verdict, r.findings])).toEqual([
        [4, 'pending', undefined, 0],
        [3, 'failed', undefined, 0],
        [2, 'succeeded', 'safe', 0],
        [1, 'succeeded', 'breaks-now', 2],
      ]);
      expect(page.items[3]).toMatchObject({
        repo: 'host',
        headSha: sha(1),
        headRef: 'feat/pr-1',
        baseRef: 'main',
        durationMs: 4_000,
      });
      expect(page.items[1]?.reason).toEqual({ code: 'CLONE_FAILED', message: 'Could not clone' });
    });

    it('filters by repo, status and verdict, and finds text in the repo, branch or commit', async () => {
      await seed();
      const prs = async (query: Omit<Parameters<HubService['listReviews']>[0], 'limit'>) =>
        (await hub.listReviews({ limit: 50, ...query })).items.map((r) => r.pr);
      expect(await prs({ status: 'failed' })).toEqual([3]);
      expect(await prs({ verdict: 'breaks-now' })).toEqual([1]);
      expect(await prs({ repo: 'cart' })).toEqual([]);
      expect(await prs({ q: 'PR-2' })).toEqual([2]);
      expect(await prs({ q: sha(1) })).toEqual([1]);
      expect(await prs({ q: '.*' })).toEqual([]);
    });

    it('sorts by PR number or status in either direction, and pages by position with a total', async () => {
      await seed();
      const prs = async (query: Omit<Parameters<HubService['listReviews']>[0], 'limit'>) =>
        (await hub.listReviews({ limit: 50, ...query })).items.map((r) => r.pr);
      expect(await prs({ sort: 'pr', order: 'asc' })).toEqual([1, 2, 3, 4]);
      expect(await prs({ sort: 'pr', order: 'desc' })).toEqual([4, 3, 2, 1]);
      // Ties in status are broken by when the review was started.
      expect(await prs({ sort: 'status', order: 'asc' })).toEqual([3, 4, 1, 2]);
      const first = await hub.listReviews({ limit: 3, sort: 'pr', order: 'asc' });
      expect(first.nextCursor).not.toBeNull();
      const second = await hub.listReviews({
        limit: 3,
        sort: 'pr',
        order: 'asc',
        cursor: first.nextCursor ?? '',
      });
      expect(second.items.map((r) => r.pr)).toEqual([4]);
      expect(second.nextCursor).toBeNull();
    });

    it('shows one review with the evidence: findings worst first, brain versions, model calls and cost', async () => {
      await seed();
      const review = await hub.getReview(key(1));
      expect(review).toMatchObject({
        repo: 'host',
        pr: 1,
        status: 'succeeded',
        verdict: 'breaks-now',
        brainVersions: [{ repoId: 'host', version: 3 }],
        tokens: { input: 100, output: 20 },
        conflictsWith: [],
        dependsOn: [],
        changes: [],
      });
      expect(review.modelCalls).toHaveLength(1);
      expect(review.modelCalls[0]).toMatchObject({ prompt: 'impact-analyser@1', model: 'llama' });
      expect(review.findings.map((f) => [f.severity, f.title])).toEqual([
        ['high', 'Card removed'],
        ['low', 'Odd name'],
      ]);
      expect(review.findings[0]).toMatchObject({
        provider: { repo: 'host', path: 'src/ui.jsx', line: 12 },
        consumers: [{ repo: 'cart', path: 'src/App.jsx', line: 3, verdict: 'breaks-now' }],
        verified: true,
        commented: false,
      });
      expect(review.findings[0]).not.toHaveProperty('schemaVersion');
      // A break a compiler confirmed says so, also through the API's own schema.
      const verified = { by: 'tsc', message: "TS2322: Type 'number' is not assignable." };
      expect(review.findings[1]?.consumers[0]).toMatchObject({ verified });
      expect(reviewDetailSchema.parse(review).findings[1]?.consumers[0]).toMatchObject({
        verified,
      });
    });

    it('shows what the gate decided: would block, why, the override and a timed-out wait', async () => {
      await seed();
      await reviews().claim(key(5), { headRef: 'feat/pr-5', baseRef: 'main', now: at(300) });
      await reviews().advance(
        key(5),
        'succeeded',
        { wouldBlock: true, blockedBy: ['breaks_now'] },
        at(330),
      );
      await reviews().setOverride(key(5), {
        by: 'alice',
        at: at(500),
        label: 'allow-break',
        allowed: false,
        permission: 'read',
        reason: 'Alice has read access only.',
      });
      await reviews().markTimedOut(key(4), at(900));

      const blocked = await hub.getReview(key(5));
      expect(blocked).toMatchObject({
        wouldBlock: true,
        blockedBy: ['breaks_now'],
        override: {
          by: 'alice',
          at: at(500).toISOString(),
          label: 'allow-break',
          allowed: false,
          permission: 'read',
          reason: 'Alice has read access only.',
        },
      });
      expect(blocked).not.toHaveProperty('timedOutAt');

      const page = await hub.listReviews({ limit: 50 });
      const waiting = page.items.find((r) => r.pr === 4);
      expect(waiting?.timedOutAt).toBe(at(900).toISOString());
      expect(page.items.find((r) => r.pr === 3)).not.toHaveProperty('override');
    });

    it('shows each finding’s confidence, estimated stage and outcome, and none for one stored before they existed', async () => {
      await seed();
      await kept().settleClosed('host', 1, true);
      const [high] = (await hub.getReview(key(1))).findings;
      expect(high).toMatchObject({
        confidence: 'high',
        estimatedStage: 'consumer-build',
        outcome: 'merged_unresolved',
      });
      expect(typeof high?.outcomeAt).toBe('string');

      await db
        .collection('findings')
        .updateMany(
          {},
          { $unset: { confidence: '', estimatedStage: '', outcome: '', outcomeAt: '' } },
        );
      const [old] = (await hub.getReview(key(1))).findings;
      expect(old).not.toHaveProperty('outcome');
      expect(old).not.toHaveProperty('confidence');
      expect(old).not.toHaveProperty('estimatedStage');
    });

    it('shows a failed review with its reason and no findings', async () => {
      await seed();
      const review = await hub.getReview(key(3));
      expect(review).toMatchObject({
        status: 'failed',
        reason: { code: 'CLONE_FAILED', message: 'Could not clone' },
        findings: [],
        brainVersions: [],
        modelCalls: [],
      });
    });

    it('answers REVIEW_NOT_FOUND for a review that does not exist', async () => {
      await seed();
      await expect(hub.getReview(key(1, 99))).rejects.toMatchObject({
        code: 'REVIEW_NOT_FOUND',
        status: 404,
      });
    });

    it('refuses a cursor it did not make', async () => {
      await expect(hub.listReviews({ limit: 1, cursor: 'garbage' })).rejects.toThrow();
    });
  });

  describe('listProblems', () => {
    const problems = [
      { path: 'src/b.ts', message: 'Unexpected token at line 3' },
      { path: 'src/a.ts', message: 'Unknown syntax: decorators' },
      { path: 'src/a.ts', message: 'Unexpected end of file' },
      { path: 'lib/c.js', message: 'Unexpected token at line 9' },
    ];
    /** host, scanned with the problems above, and cart, scanned with none. */
    async function withProblems() {
      await register('host');
      await register('cart');
      const { profile, result } = await scanFiles('host', mfeHost(['Button']));
      await store.saveVersion(
        {
          repoId: 'host',
          commitSha: sha(1),
          stack: profile,
          result: { ...result, problems },
          scannedAt: at(1),
        },
        { makeCurrent: true },
      );
      await scan('cart', mfeRemote('cart', ['Button'], true), 2);
    }
    const paths = async (
      query: Omit<Parameters<HubService['listProblems']>[1], 'limit'>,
      repo = 'host',
    ) =>
      (await hub.listProblems(repo, { limit: 50, ...query })).items.map(
        (p) => `${p.path}|${p.message}`,
      );

    it('lists the problems of the current version with the version and a total, by path', async () => {
      await withProblems();
      const page = await hub.listProblems('host', { limit: 50 });
      expect(page.version).toBe(1);
      expect(page.total).toBe(4);
      expect(page.nextCursor).toBeNull();
      expect(page.items.map((p) => p.path)).toEqual([
        'lib/c.js',
        'src/a.ts',
        'src/a.ts',
        'src/b.ts',
      ]);
    });

    it('keeps the order the scan found equal paths in, whichever direction', async () => {
      await withProblems();
      expect(await paths({})).toEqual([
        'lib/c.js|Unexpected token at line 9',
        'src/a.ts|Unknown syntax: decorators',
        'src/a.ts|Unexpected end of file',
        'src/b.ts|Unexpected token at line 3',
      ]);
      expect((await paths({ order: 'desc' })).slice(1, 3)).toEqual([
        'src/a.ts|Unknown syntax: decorators',
        'src/a.ts|Unexpected end of file',
      ]);
    });

    it('sorts by message', async () => {
      await withProblems();
      expect((await paths({ sort: 'message' }))[0]).toBe('src/a.ts|Unexpected end of file');
      expect((await paths({ sort: 'message', order: 'desc' }))[0]).toBe(
        'src/a.ts|Unknown syntax: decorators',
      );
    });

    it('finds text in the path or the message, ignoring case and patterns', async () => {
      await withProblems();
      expect(await paths({ q: 'UNEXPECTED TOKEN' })).toEqual([
        'lib/c.js|Unexpected token at line 9',
        'src/b.ts|Unexpected token at line 3',
      ]);
      expect(await paths({ q: 'lib/' })).toEqual(['lib/c.js|Unexpected token at line 9']);
      expect(await paths({ q: '.*' })).toEqual([]);
    });

    it('pages by position with a total, and stops on the last page', async () => {
      await withProblems();
      const first = await hub.listProblems('host', { limit: 3 });
      expect(first.items).toHaveLength(3);
      expect(first.nextCursor).not.toBeNull();
      const second = await hub.listProblems('host', { limit: 3, cursor: first.nextCursor ?? '' });
      expect(second.items.map((p) => p.path)).toEqual(['src/b.ts']);
      expect(second.nextCursor).toBeNull();
      expect(second.total).toBe(4);
    });

    it('answers an empty list for a repo with no problems, and version null for one never scanned', async () => {
      await withProblems();
      await register('catalog');
      expect(await hub.listProblems('cart', { limit: 50 })).toEqual({
        version: 1,
        items: [],
        nextCursor: null,
        total: 0,
      });
      expect(await hub.listProblems('catalog', { limit: 50 })).toEqual({
        version: null,
        items: [],
        nextCursor: null,
        total: 0,
      });
    });

    it('answers REPO_NOT_FOUND for a repo that is not registered, and refuses a cursor it did not make', async () => {
      await withProblems();
      await expect(hub.listProblems('ghost', { limit: 5 })).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
        status: 404,
      });
      await expect(hub.listProblems('host', { limit: 1, cursor: 'garbage' })).rejects.toThrow();
    });

    it('says which technologies no extractor reads, on the stack of the repo detail', async () => {
      await withProblems();
      const detail = await hub.getRepo('host');
      expect(detail.stack?.unsupported).toEqual(expect.any(Array));
    });
  });

  describe('listContracts', () => {
    const BUTTON = 'host:component:./ui#Button';
    const MODULE = 'host:federation-module:./ui';
    const ids = async (query: Parameters<HubService['listContracts']>[0]) =>
      (await hub.listContracts(query)).items.map((c) => c.contractId);

    it('lists what repos use, with the provider, the kind and how widely, the most used first', async () => {
      await world();
      const page = await hub.listContracts({ limit: 50 });
      // Three stored usages, but two extractors saw the same line, so two places.
      expect(page).toEqual({
        items: [
          {
            contractId: BUTTON,
            providerRepo: 'host',
            kind: 'component',
            consumerRepos: 1,
            uses: 2,
          },
          {
            contractId: MODULE,
            providerRepo: 'host',
            kind: 'federation-module',
            consumerRepos: 1,
            uses: 1,
          },
        ],
        nextCursor: null,
        total: 2,
      });
    });

    it('counts a place once when two extractors found it, the same number the detail shows', async () => {
      await world();
      const before = (await hub.listContracts({ limit: 50 })).items.find(
        (c) => c.contractId === BUTTON,
      );
      const bucket = db.collection('reverse_index');
      const doc = await bucket.findOne({ contractId: BUTTON });
      const consumers = (doc?.['consumers'] ?? []) as { producedBy: string }[];
      expect(consumers.length).toBeGreaterThan(0);
      // A second extractor sees every place the first one saw.
      await bucket.updateOne(
        { contractId: BUTTON },
        {
          $set: {
            consumers: [
              ...consumers,
              ...consumers.map((c) => ({ ...c, producedBy: 'other@1.0.0' })),
            ],
          },
        },
      );
      const after = (await hub.listContracts({ limit: 50 })).items.find(
        (c) => c.contractId === BUTTON,
      );
      expect(after?.uses).toBe(before?.uses);
    });

    it('lists nothing before anything is linked, and not a contract nobody uses', async () => {
      expect(await hub.listContracts({ limit: 50 })).toEqual({
        items: [],
        nextCursor: null,
        total: 0,
      });
      await register('host');
      await scan('host', mfeHost(['Button', 'Card']), 1);
      await store.requestIndexUpdate();
      expect((await hub.listContracts({ limit: 50 })).total).toBe(0);
    });

    it('finds contracts by text in the id, ignoring case and patterns', async () => {
      await world();
      expect(await ids({ limit: 50, q: 'BUTTON' })).toEqual([BUTTON]);
      expect(await ids({ limit: 50, q: 'federation-module' })).toEqual([MODULE]);
      expect(await ids({ limit: 50, q: '.*' })).toEqual([]);
    });

    it('keeps the contracts of one provider', async () => {
      await world();
      expect(await ids({ limit: 50, providerRepo: 'host' })).toHaveLength(2);
      expect(await ids({ limit: 50, providerRepo: 'cart' })).toEqual([]);
    });

    it('sorts by id, provider, kind, repos or uses, in either direction, ties by id', async () => {
      await world();
      expect(await ids({ limit: 50, sort: 'contractId', order: 'asc' })).toEqual([BUTTON, MODULE]);
      expect(await ids({ limit: 50, sort: 'contractId', order: 'desc' })).toEqual([MODULE, BUTTON]);
      expect(await ids({ limit: 50, sort: 'kind', order: 'asc' })).toEqual([BUTTON, MODULE]);
      expect(await ids({ limit: 50, sort: 'uses', order: 'asc' })).toEqual([MODULE, BUTTON]);
      expect(await ids({ limit: 50, sort: 'uses', order: 'desc' })).toEqual([BUTTON, MODULE]);
      expect(await ids({ limit: 50, sort: 'providerRepo', order: 'asc' })).toEqual([
        BUTTON,
        MODULE,
      ]);
      expect(await ids({ limit: 50, sort: 'consumerRepos', order: 'asc' })).toEqual([
        BUTTON,
        MODULE,
      ]);
    });

    it('pages by position with a total, and stops on the last page', async () => {
      await world();
      const first = await hub.listContracts({ limit: 1, sort: 'contractId', order: 'asc' });
      expect(first.items.map((c) => c.contractId)).toEqual([BUTTON]);
      expect(first.total).toBe(2);
      expect(first.nextCursor).not.toBeNull();
      const second = await hub.listContracts({
        limit: 1,
        sort: 'contractId',
        order: 'asc',
        cursor: first.nextCursor ?? '',
      });
      expect(second.items.map((c) => c.contractId)).toEqual([MODULE]);
      expect(second.nextCursor).toBeNull();
    });

    it('refuses a cursor it did not make', async () => {
      await expect(hub.listContracts({ limit: 1, cursor: 'garbage' })).rejects.toThrow();
    });
  });

  describe('listScans', () => {
    const key = (repoId: string, n: number, type: ScanKey['type'] = 'full'): ScanKey => ({
      repoId,
      sha: sha(n),
      type,
    });

    it('lists scans by when they last changed, newest first, with their state', async () => {
      await jobs.register(key('host', 1), { now: at(1) });
      await jobs.register(key('cart', 2), { now: at(2) });
      await jobs.markFailed(
        key('cart', 2),
        { code: 'GIT_REPO_TOO_LARGE', message: 'too big' },
        {
          final: true,
          attempts: 1,
          now: at(5),
        },
      );
      await jobs.register(key('host', 3, 'incremental'), { now: at(3) });
      const { items, total } = await hub.listScans({ limit: 10 });
      expect(total).toBe(3);
      expect(items.map((s) => [s.repoId, s.status])).toEqual([
        ['cart', 'dead'],
        ['host', 'queued'],
        ['host', 'queued'],
      ]);
      expect(items[0]).toMatchObject({
        sha: sha(2),
        type: 'full',
        attempts: 1,
        error: { code: 'GIT_REPO_TOO_LARGE', message: 'too big' },
        createdAt: at(2).toISOString(),
        updatedAt: at(5).toISOString(),
        finishedAt: at(5).toISOString(),
      });
    });

    it('narrows by repo and by status, and counts what matches', async () => {
      await jobs.register(key('host', 1), { now: at(1) });
      await jobs.register(key('cart', 2), { now: at(2) });
      await jobs.markFailed(
        key('cart', 2),
        { code: 'X', message: 'x' },
        { final: true, attempts: 1, now: at(3) },
      );
      await jobs.register(key('cart', 4), { now: at(4) });
      const ids = async (filter: Omit<Parameters<HubService['listScans']>[0], 'limit'>) =>
        (await hub.listScans({ ...filter, limit: 10 })).items.map((s) => `${s.repoId}:${s.status}`);
      expect(await ids({ status: 'dead' })).toEqual(['cart:dead']);
      expect(await ids({ repoId: 'cart' })).toEqual(['cart:queued', 'cart:dead']);
      expect(await ids({ repoId: 'cart', status: 'queued' })).toEqual(['cart:queued']);
      expect(await ids({ repoId: 'host', status: 'dead' })).toEqual([]);
      expect((await hub.listScans({ limit: 1, repoId: 'cart' })).total).toBe(2);
    });

    it('finds scans by part of the repo id or the commit, ignoring case, and takes the text as text', async () => {
      await jobs.register(key('host', 1), { now: at(1) });
      await jobs.register(key('cart', 2), { now: at(2) });
      const ids = async (q: string) =>
        (await hub.listScans({ limit: 10, q })).items.map((s) => s.repoId);
      expect(await ids('CAR')).toEqual(['cart']);
      expect(await ids(sha(1).toUpperCase())).toEqual(['host']);
      expect(await ids('.*')).toEqual([]);
      expect((await hub.listScans({ limit: 10, q: 'o' })).total).toBe(1);
    });

    it('sorts either way, by repo id, status or attempts, with ties broken by id', async () => {
      await jobs.register(key('host', 1), { now: at(1) });
      await jobs.register(key('cart', 2), { now: at(2) });
      await jobs.markFailed(
        key('cart', 2),
        { code: 'X', message: 'x' },
        { final: true, attempts: 3, now: at(3) },
      );
      await jobs.register(key('catalog', 4), { now: at(4) });
      const order = async (query: Partial<Parameters<HubService['listScans']>[0]>) =>
        (await hub.listScans({ limit: 10, ...query })).items.map((s) => s.repoId);
      expect(await order({ sort: 'repoId', order: 'asc' })).toEqual(['cart', 'catalog', 'host']);
      expect(await order({ sort: 'repoId', order: 'desc' })).toEqual(['host', 'catalog', 'cart']);
      expect(await order({ sort: 'attempts', order: 'desc' })).toEqual(['cart', 'host', 'catalog']);
      expect((await order({ sort: 'status', order: 'asc' }))[0]).toBe('cart');
      expect(await order({ sort: 'createdAt', order: 'asc' })).toEqual(['host', 'cart', 'catalog']);
    });

    it('pages without gaps or repeats, even for scans that changed in the same millisecond', async () => {
      for (let i = 1; i <= 7; i += 1) await jobs.register(key('host', i), { now: at(1) });
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await hub.listScans({ limit: 3, ...(cursor !== undefined && { cursor }) });
        expect(page.total).toBe(7);
        seen.push(...page.items.map((s) => s.sha));
        cursor = page.nextCursor ?? undefined;
        pages += 1;
      } while (cursor !== undefined);
      expect(pages).toBe(3);
      expect(new Set(seen).size).toBe(7);
    });

    it('refuses a cursor it did not make, including the ones this list used to give', async () => {
      for (const cursor of [
        'garbage',
        encodeCursor(['x']),
        encodeCursor(['1700000000000', new ObjectId().toHexString()]),
        encodeCursor(['-1']),
      ])
        await expect(hub.listScans({ limit: 1, cursor })).rejects.toThrow(InvalidCursorError);
    });

    it('is empty, with a total of 0, when there are no scans', async () => {
      expect(await hub.listScans({ limit: 10 })).toEqual({ items: [], nextCursor: null, total: 0 });
    });
  });

  describe('listAudit', () => {
    it('lists entries newest first as the API shows them', async () => {
      const first = await audit.start({
        actor: 'admin-token',
        action: 'repo.register',
        target: { type: 'repo', id: 'host' },
        requestId: 'r1',
        ip: '10.0.0.1',
        details: { after: { trackedBranch: 'main' } },
      });
      await audit.finish(first, 'succeeded');
      await audit.start({
        actor: 'admin-token',
        action: 'scan.enqueue',
        target: { type: 'repo', id: 'host' },
        requestId: 'r2',
      });
      const { items, nextCursor, total } = await hub.listAudit({ limit: 10 });
      expect(nextCursor).toBeNull();
      expect(total).toBe(2);
      expect(items.map((e) => e.action)).toEqual(['scan.enqueue', 'repo.register']);
      expect(items[1]).toEqual({
        id: first,
        actor: 'admin-token',
        action: 'repo.register',
        target: { type: 'repo', id: 'host' },
        outcome: 'succeeded',
        requestId: 'r1',
        ip: '10.0.0.1',
        details: { after: { trackedBranch: 'main' } },
        at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) as string,
        finishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) as string,
      });
      expect(items[0]).not.toHaveProperty('finishedAt');
      expect(items[0]).not.toHaveProperty('schemaVersion');
    });

    it('narrows and pages like the log does', async () => {
      for (const [actor, id] of [
        ['a', 'x'],
        ['b', 'x'],
        ['a', 'y'],
      ] as const)
        await audit.start({
          actor,
          action: 'repo.update',
          target: { type: 'repo', id },
          requestId: id,
        });
      const first = await hub.listAudit({ actor: 'a', limit: 1 });
      expect(first.items.map((e) => e.target.id)).toEqual(['y']);
      const second = await hub.listAudit({
        actor: 'a',
        limit: 1,
        cursor: first.nextCursor ?? '',
      });
      expect(second.items.map((e) => e.target.id)).toEqual(['x']);
      expect(second.total).toBe(2);
      expect((await hub.listAudit({ targetId: 'x', limit: 10 })).items).toHaveLength(2);
    });
  });

  describe('suggestRepos', () => {
    /** host declares cart, catalog's container (`remote`) and account; only cart is tracked. */
    async function setup() {
      await register('host');
      await register('cart');
      await register('account', { enabled: false });
      await scan('host', mfeHost(['Button'], ['cart', 'remote', 'account']), 1);
      await scan('cart', mfeRemote('cart', ['Button'], true), 2);
      // Suggestions are read from the index's link reports, so they are as fresh as its last pass.
      await store.requestIndexUpdate();
    }

    it('lists the remotes nobody provides with the registered repo that may be it', async () => {
      await setup();
      const { items, nextCursor } = await hub.suggestRepos({ limit: 10 });
      expect(nextCursor).toBeNull();
      expect(items.map((s) => [s.container, s.candidates])).toEqual([
        ['account', [{ repoId: 'account', reason: 'disabled' }]],
        ['remote', []],
      ]);
      expect(items[0]?.declaredBy.map((d) => d.repoId)).toEqual(['host']);
    });

    it('pages by container and refuses a cursor it did not make', async () => {
      await setup();
      const first = await hub.suggestRepos({ limit: 1 });
      expect(first.items.map((s) => s.container)).toEqual(['account']);
      expect(first.nextCursor).not.toBeNull();
      const second = await hub.suggestRepos({ limit: 1, cursor: first.nextCursor ?? '' });
      expect(second.items.map((s) => s.container)).toEqual(['remote']);
      expect(second.nextCursor).toBeNull();
      await expect(hub.suggestRepos({ limit: 1, cursor: 'nope' })).rejects.toBeInstanceOf(
        InvalidCursorError,
      );
    });

    it('has nothing to suggest on an empty hub, and once every remote is tracked', async () => {
      expect(await hub.suggestRepos({ limit: 10 })).toEqual({ items: [], nextCursor: null });
      await register('host');
      await register('cart');
      await scan('host', mfeHost(['Button'], ['cart']), 1);
      await scan('cart', mfeRemote('cart', ['Button'], true), 2);
      await store.requestIndexUpdate();
      expect((await hub.suggestRepos({ limit: 10 })).items).toEqual([]);
    });
  });
  describe('deleted repos', () => {
    it('leaves a deleted repo out of the repos, scans and reviews, and lists it on request', async () => {
      await world();
      await jobs.register({ repoId: 'host', sha: sha(1), type: 'full' });
      await jobs.register({ repoId: 'cart', sha: sha(2), type: 'full' });
      const runs = new ReviewRuns(db);
      await runs.claim({ repo: 'host', pr: 1, headSha: sha(3) });
      await runs.claim({ repo: 'cart', pr: 2, headSha: sha(4) });

      await store.softDeleteRepo('host', at(9));
      await store.requestIndexUpdate();

      const live = await hub.listRepos({ limit: 10 });
      expect(live.items.map((r) => r.repoId)).not.toContain('host');
      expect(live.items[0]).toMatchObject({ deletedAt: null, purgeAt: null });
      const waiting = await hub.listRepos({ limit: 10, deleted: true });
      expect(waiting.total).toBe(1);
      expect(waiting.items[0]).toMatchObject({
        repoId: 'host',
        deletedAt: at(9).toISOString(),
        purgeAt: new Date(at(9).getTime() + 15 * 86_400_000).toISOString(),
      });
      await expect(hub.getRepo('host')).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
      expect((await hub.listScans({ limit: 10 })).items.map((s) => s.repoId)).toEqual(['cart']);
      expect((await hub.listReviews({ limit: 10 })).items.map((r) => r.repo)).toEqual(['cart']);
      await expect(hub.getReview({ repo: 'host', pr: 1, headSha: sha(3) })).rejects.toMatchObject({
        code: 'REVIEW_NOT_FOUND',
      });
      expect((await hub.listContracts({ limit: 10 })).total).toBe(0);
    });

    it('says what a delete would affect', async () => {
      await world();
      await jobs.register({ repoId: 'host', sha: sha(1), type: 'full' });
      await jobs.register({ repoId: 'host', sha: sha(2), type: 'full' });
      await jobs.markRunning({ repoId: 'host', sha: sha(2), type: 'full' }, 1);
      await new ReviewRuns(db).claim({ repo: 'host', pr: 1, headSha: sha(3) });

      const preview = await hub.deletionPreview('host');
      expect(preview).toMatchObject({
        repoId: 'host',
        usedBy: [{ repoId: 'cart' }],
        uses: [],
        openReviews: 1,
        queuedScans: 1,
        runningScans: 1,
        keepDays: 15,
      });
      expect((await hub.deletionPreview('cart')).uses).toMatchObject([{ repoId: 'host' }]);
      await expect(hub.deletionPreview('nope')).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
    });
  });
});
