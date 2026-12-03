import { UnrecoverableError } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import type { Checkout } from '../../src/git/clone.js';
import { createQueueConnection } from '../../src/jobs/redis.js';
import { ScanJobs } from '../../src/jobs/scan-jobs.js';
import { createLogger } from '../../src/lib/logger.js';
import { GitHubApiUnavailableError } from '../../src/hosts/errors.js';
import { ReviewQueue, reviewJobId } from '../../src/review/queue.js';
import { RepoSlots } from '../../src/review/repo-slots.js';
import { ReviewRuns, type ReviewKey, type ReviewRunDoc } from '../../src/review/runs.js';
import {
  createReviewWorker,
  type ReviewExecutor,
  type ReviewWorker,
} from '../../src/review/worker.js';
import { createScanService } from '../../src/services/scan.js';
import { removeTrees, writeTree } from '../helpers/fixture-dir.js';
import { passthroughHosts } from '../helpers/hosts.js';
import { connectRedis, dropPrefix, REDIS_URL, uniquePrefix, waitFor } from '../helpers/redis.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

const logger = createLogger('silent');
const sha = (n: number) => n.toString(16).padStart(40, '0');
const key = (pr = 1, head = 1): ReviewKey => ({ repo: 'host', pr, headSha: sha(head) });
const BASE = sha(900);

describe('review queue and worker', () => {
  let replSet: MongoMemoryReplSet;
  let mongo: MongoClient;
  let redis: Redis;
  let db: Db;
  let store: BrainStore;
  let scanJobs: ScanJobs;
  let runs: ReviewRuns;
  let prefix: string;
  let queue: ReviewQueue;
  let executed: ReviewRunDoc[];
  const workers: ReviewWorker[] = [];

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    mongo = createMongoClient(replSet.getUri());
    redis = await connectRedis();
  }, 180_000);

  afterAll(async () => {
    await removeTrees();
    redis.disconnect();
    await mongo.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = mongo.db('review-worker');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    scanJobs = new ScanJobs(db);
    runs = new ReviewRuns(db);
    prefix = uniquePrefix();
    executed = [];
    queue = new ReviewQueue({
      connection: createQueueConnection(REDIS_URL, logger),
      prefix,
      attempts: 2,
      backoffMs: 20,
    });
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((w) => w.close(50)));
    await queue.close();
    await dropPrefix(redis, prefix);
  });

  const recording: ReviewExecutor = ({ run }) => {
    executed.push(run);
    return Promise.resolve({ status: 'succeeded' });
  };

  function startWorker(extra: Partial<Parameters<typeof createReviewWorker>[0]> = {}) {
    const worker = createReviewWorker({
      connection: createQueueConnection(REDIS_URL, logger),
      runs,
      store,
      scanJobs,
      executor: recording,
      logger,
      prefix,
      concurrency: 2,
      baseWaitMs: 5_000,
      jobTimeoutMs: 10_000,
      waitPollMs: 40,
      ...extra,
    });
    workers.push(worker);
    return worker;
  }

  /** Claims the run and puts it on the queue, as the webhook does. */
  async function claim(k: ReviewKey, baseSha = BASE) {
    await runs.claim(k, { baseSha });
    await queue.enqueue(k);
  }

  const statusOf = (k: ReviewKey, ...wanted: string[]) =>
    waitFor(
      async () => {
        const run = await runs.get(k);
        return run !== undefined && wanted.includes(run.status) ? run : undefined;
      },
      `run ${wanted.join(' or ')}`,
    );

  it('runs a claimed run, pinning the brains, and ends it with the executor’s result', async () => {
    const dir = await writeTree(mfeHost(['Button'], ['cart']));
    await store.registerRepo({
      repoId: 'host',
      host: 'github',
      gitUrl: 'https://github.com/acme/host.git',
      trackedBranch: 'main',
    });
    await createScanService(() => Promise.resolve(store), {
      policy: { allowedGitHosts: ['github.com'] },
      hosts: passthroughHosts().hosts,
      clone: (options): Promise<Checkout> =>
        Promise.resolve({
          dir,
          sha: options.ref ?? '',
          url: options.url,
          dispose: () => Promise.resolve(),
        }),
    }).scan({ repoId: 'host', sha: BASE, type: 'full' }, new AbortController().signal);
    startWorker();
    await claim(key());
    const run = await statusOf(key(), 'succeeded');
    expect(run.brainVersions).toEqual([{ repoId: 'host', version: 1 }]);
    expect(run.brainBehind).toBe(false);
    expect(executed).toHaveLength(1);
    expect(executed[0]?.status).toBe('running');
    // The first head the PR has reviewed is its review 1, and the executor is told so.
    expect(run.reviewNo).toBe(1);
    expect(executed[0]?.reviewNo).toBe(1);
  });

  it('keeps a PR’s own repo on the version it was reviewed against when it is run again, and refreshes the rest', async () => {
    for (const repoId of ['host', 'cart'])
      await store.registerRepo({
        repoId,
        host: 'github',
        gitUrl: `https://github.com/acme/${repoId}.git`,
        trackedBranch: 'main',
      });
    const save = async (repoId: string, files: Record<string, string>, c: string) => {
      const { profile, result } = await scanFiles(repoId, files);
      await store.saveVersion({ repoId, commitSha: c.repeat(40), stack: profile, result });
    };
    await save('host', mfeHost(['Button']), '1');
    await save('cart', mfeRemote('cart', ['Button'], true), '1');
    startWorker();
    await claim(key());
    expect((await statusOf(key(), 'succeeded')).brainVersions).toEqual(
      expect.arrayContaining([
        { repoId: 'host', version: 1 },
        { repoId: 'cart', version: 1 },
      ]),
    );

    // Both branches move on; then the finished review is run again.
    await save('host', mfeHost(['Button', 'Card']), '2');
    await save('cart', mfeRemote('cart', ['Button', 'Card'], true), '2');
    const again = await runs.requeue(key());
    await queue.enqueue(key(), again?.reruns ?? 1);
    await waitFor(() => Promise.resolve(executed.length === 2 ? true : undefined), 'second run');

    const run = await statusOf(key(), 'succeeded');
    expect(run.reruns).toBe(1);
    expect(run.brainVersions).toEqual(
      expect.arrayContaining([
        { repoId: 'host', version: 1 },
        { repoId: 'cart', version: 2 },
      ]),
    );
  });

  it('stores the verdict the executor reached on the run', async () => {
    startWorker({ executor: () => Promise.resolve({ status: 'succeeded', verdict: 'at-risk' }) });
    await claim(key());
    expect((await statusOf(key(), 'succeeded')).verdict).toBe('at-risk');
  });

  describe('the cost of a review', () => {
    const call = (n: number) => ({
      role: 'impact-analyser',
      prompt: 'impact-analyser@1',
      provider: 'local-ollama',
      model: 'qwen',
      inputTokens: 100 + n,
      outputTokens: 10,
      durationMs: 50,
    });

    it('keeps what the PR does to the contracts around it, for other reviews to compare against', async () => {
      const delta = {
        changed: [
          {
            contractId: 'host:component:./ui#Card',
            name: './ui#Card',
            kind: 'component',
            change: 'removed' as const,
            severity: 'breaking' as const,
            parts: [
              {
                part: 'export',
                name: 'Card',
                change: 'removed' as const,
                severity: 'breaking' as const,
              },
            ],
          },
        ],
        addedUses: [],
      };
      startWorker({ executor: () => Promise.resolve({ status: 'succeeded', delta }) });
      await claim(key());

      expect((await statusOf(key(), 'succeeded')).delta).toEqual(delta);
    });

    it('keeps no delta for a run that did not get that far', async () => {
      startWorker({
        executor: () =>
          Promise.resolve({
            status: 'skipped',
            reason: { code: 'REVIEW_NO_BASELINE', message: 'x' },
          }),
      });
      await claim(key());
      expect((await statusOf(key(), 'skipped')).delta).toBeUndefined();
    });

    it('keeps each model call with its prompt version, the token totals, and how long the review took', async () => {
      startWorker({
        executor: async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return { status: 'succeeded', modelCalls: [call(0), call(1)] };
        },
      });
      await claim(key());

      const run = await statusOf(key(), 'succeeded');
      expect(run.modelCalls).toEqual([call(0), call(1)]);
      expect(run.tokens).toEqual({ input: 201, output: 20 });
      expect(run.durationMs).toBeGreaterThanOrEqual(30);
    });

    it('keeps at most 200 calls but counts the tokens of all of them', async () => {
      const many = Array.from({ length: 250 }, (_, n) => call(n));
      startWorker({ executor: () => Promise.resolve({ status: 'succeeded', modelCalls: many }) });
      await claim(key());

      const run = await statusOf(key(), 'succeeded');
      expect(run.modelCalls).toHaveLength(200);
      expect(run.tokens?.output).toBe(2_500);
    });

    it('records the time of a review that used no model, and no calls or tokens', async () => {
      startWorker();
      await claim(key());

      const run = await statusOf(key(), 'succeeded');
      expect(run.durationMs).toEqual(expect.any(Number));
      expect(run.modelCalls).toBeUndefined();
      expect(run.tokens).toBeUndefined();
    });
  });

  it('goes ahead at once, and says so, when nothing is updating the behind brain', async () => {
    startWorker();
    await claim(key());
    const run = await statusOf(key(), 'succeeded');
    expect(run.brainBehind).toBe(true);
  });

  it('holds while the PR repo’s update to the base is queued, then runs against it', async () => {
    await scanJobs.register({ repoId: 'host', sha: BASE, type: 'incremental' });
    startWorker();
    await claim(key());
    await statusOf(key(), 'waiting');
    expect(executed).toEqual([]);
    await scanJobs.markSucceeded(
      { repoId: 'host', sha: BASE, type: 'incremental' },
      { version: 1 },
    );
    const run = await statusOf(key(), 'succeeded');
    expect(run.brainBehind).toBe(false);
  });

  it('tells the PR once that it waits, however many times it looks again', async () => {
    await scanJobs.register({ repoId: 'host', sha: BASE, type: 'incremental' });
    const onWaiting = vi.fn(() => Promise.resolve());
    startWorker({ onWaiting });
    await claim(key());
    await statusOf(key(), 'waiting');
    await new Promise((r) => setTimeout(r, 200)); // several polls of 40 ms
    expect(onWaiting).toHaveBeenCalledTimes(1);
    expect(onWaiting).toHaveBeenCalledWith(expect.objectContaining({ pr: 1, status: 'waiting' }));
    await scanJobs.markSucceeded(
      { repoId: 'host', sha: BASE, type: 'incremental' },
      { version: 1 },
    );
    await statusOf(key(), 'succeeded');
    expect(onWaiting).toHaveBeenCalledTimes(1);
  });

  it('does not tell the PR anything when the brain is not being waited for', async () => {
    const onWaiting = vi.fn(() => Promise.resolve());
    startWorker({ onWaiting });
    await claim(key());
    await statusOf(key(), 'succeeded');
    expect(onWaiting).not.toHaveBeenCalled();
  });

  it('holds while the brain is mid-update to the base, then runs', async () => {
    await store.registerRepo({
      repoId: 'host',
      host: 'github',
      gitUrl: 'https://github.com/acme/host.git',
      trackedBranch: 'main',
    });
    let release = (): void => undefined;
    const busy = store.updateBrain(
      'host',
      { targetSha: BASE },
      () => new Promise<void>((r) => (release = r)),
    );
    startWorker();
    await claim(key());
    await statusOf(key(), 'waiting');
    release();
    await busy.catch(() => undefined);
    await statusOf(key(), 'succeeded');
  });

  it('stops waiting after baseWaitMs and uses the last committed version', async () => {
    await scanJobs.register({ repoId: 'host', sha: BASE, type: 'incremental' });
    startWorker({ baseWaitMs: 300 });
    await claim(key());
    const run = await statusOf(key(), 'succeeded');
    expect(run.brainBehind).toBe(true);
    expect(run.updatedAt.getTime() - run.createdAt.getTime()).toBeGreaterThanOrEqual(250);
  });

  it('reads the wait for the brain again each time a waiting run comes back, so a shorter wait applies to runs already waiting', async () => {
    let waitMs = 60_000;
    await scanJobs.register({ repoId: 'host', sha: BASE, type: 'incremental' });
    startWorker({ baseWaitMs: () => waitMs });
    await claim(key());
    await statusOf(key(), 'waiting');
    // Shortened while it waits: it goes ahead without the brain at its next look, not after a minute.
    waitMs = 100;
    const run = await statusOf(key(), 'succeeded');
    expect(run.brainBehind).toBe(true);
  });

  it('drops a waiting run when a newer head replaces it, and runs the newer one', async () => {
    await scanJobs.register({ repoId: 'host', sha: BASE, type: 'incremental' });
    startWorker();
    await claim(key(1, 1));
    await statusOf(key(1, 1), 'waiting');
    await claim(key(1, 2));
    await scanJobs.markSucceeded(
      { repoId: 'host', sha: BASE, type: 'incremental' },
      { version: 1 },
    );
    await statusOf(key(1, 2), 'succeeded');
    await expect(runs.get(key(1, 1))).resolves.toMatchObject({ status: 'superseded' });
    expect(executed.map((r) => r.headSha)).toEqual([sha(2)]);
  });

  it('does not run a run whose PR was closed', async () => {
    await runs.claim(key(), { baseSha: BASE });
    await runs.cancel('host', 1);
    await queue.enqueue(key());
    startWorker();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(executed).toEqual([]);
    await expect(runs.get(key())).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('retries a failing executor, and fails the run with the reason after the last try', async () => {
    let calls = 0;
    startWorker({
      executor: () => {
        calls += 1;
        return Promise.reject(new Error('model unavailable'));
      },
    });
    await claim(key());
    const run = await statusOf(key(), 'failed');
    expect(run.reason).toMatchObject({ code: 'INTERNAL', message: 'model unavailable' });
    expect(calls).toBe(2);
  });

  it('waits as long as GitHub says when it limits a request, without spending a try', async () => {
    let calls = 0;
    startWorker({
      executor: () => {
        calls += 1;
        // Limited three times (more than the two tries allowed), then GitHub lets it through.
        return calls <= 3
          ? Promise.reject(
              new GitHubApiUnavailableError('it is limiting requests', new Date(Date.now() + 100)),
            )
          : Promise.resolve({ status: 'succeeded' });
      },
    });
    await claim(key());
    await statusOf(key(), 'succeeded');
    expect(calls).toBe(4);
  });

  it('retries as before when GitHub limits a request without saying when to try again', async () => {
    let calls = 0;
    startWorker({
      executor: () => {
        calls += 1;
        return Promise.reject(new GitHubApiUnavailableError('it is limiting requests'));
      },
    });
    await claim(key());
    await statusOf(key(), 'failed');
    expect(calls).toBe(2);
  });

  it('keeps the run open between tries, so a retry can still succeed', async () => {
    let calls = 0;
    startWorker({
      executor: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error('blip'))
          : Promise.resolve({ status: 'succeeded' });
      },
    });
    await claim(key());
    await statusOf(key(), 'succeeded');
    expect(calls).toBe(2);
  });

  it('queues one job for one run, however often it is asked', async () => {
    await runs.claim(key(), { baseSha: BASE });
    await Promise.all([queue.enqueue(key()), queue.enqueue(key()), queue.enqueue(key())]);
    startWorker();
    await statusOf(key(), 'succeeded');
    expect(executed).toHaveLength(1);
  });

  describe('other PRs whose review is out of date', () => {
    const other = (n: number) => ({
      repo: 'catalog',
      pr: n,
      headSha: String(n).repeat(40).slice(0, 40),
    });

    it('keeps the PRs in conflict on the run, then asks for each other review to run again', async () => {
      const asked: { key: ReviewKey; storedByThen: boolean }[] = [];
      startWorker({
        executor: () =>
          Promise.resolve({
            status: 'succeeded',
            conflictsWith: [other(1)],
            rerun: [other(1), other(2)],
          }),
        requeue: async (k) => {
          // The re-run reads this run's delta, so this run must be stored before it is asked for.
          asked.push({ key: k, storedByThen: (await runs.get(key()))?.status === 'succeeded' });
        },
      });
      await claim(key());

      const run = await statusOf(key(), 'succeeded');
      await waitFor(() => Promise.resolve(asked.length === 2 ? true : undefined), 'both asked');
      expect(run.conflictsWith).toEqual([other(1)]);
      expect(asked.map((a) => a.key)).toEqual([other(1), other(2)]);
      expect(asked.every((a) => a.storedByThen)).toBe(true);
    });

    it.each([true, false])(
      'keeps whether the review would have blocked (%s)',
      async (wouldBlock) => {
        startWorker({
          executor: () => Promise.resolve({ status: 'succeeded', wouldBlock, rerun: [] }),
        });
        await claim(key());
        expect((await statusOf(key(), 'succeeded')).wouldBlock).toBe(wouldBlock);
      },
    );

    it('keeps what blocked the check', async () => {
      startWorker({
        executor: () =>
          Promise.resolve({
            status: 'succeeded',
            wouldBlock: true,
            blockedBy: ['breaks_now', 'at_risk'],
            rerun: [],
          }),
      });
      await claim(key());
      expect((await statusOf(key(), 'succeeded')).blockedBy).toEqual(['breaks_now', 'at_risk']);
    });

    it('keeps nothing about it when the review did not say', async () => {
      startWorker({ executor: () => Promise.resolve({ status: 'succeeded', rerun: [] }) });
      await claim(key());
      expect((await statusOf(key(), 'succeeded')).wouldBlock).toBeUndefined();
    });

    it('keeps the PRs the review found it depends on', async () => {
      startWorker({
        executor: () => Promise.resolve({ status: 'succeeded', dependsOn: [other(2)], rerun: [] }),
      });
      await claim(key());
      expect((await statusOf(key(), 'succeeded')).dependsOn).toEqual([other(2)]);
    });

    it('asks for nothing when the run is not a success', async () => {
      const asked: ReviewKey[] = [];
      startWorker({
        executor: () =>
          Promise.resolve({
            status: 'skipped',
            reason: { code: 'REVIEW_NO_BASELINE', message: 'x' },
            rerun: [other(1)],
          }),
        requeue: (k) => {
          asked.push(k);
          return Promise.resolve();
        },
      });
      await claim(key());
      await statusOf(key(), 'skipped');
      expect(asked).toEqual([]);
    });

    it('does not fail the review when another review cannot be asked to run again', async () => {
      const asked: ReviewKey[] = [];
      startWorker({
        executor: () => Promise.resolve({ status: 'succeeded', rerun: [other(1), other(2)] }),
        requeue: (k) => {
          asked.push(k);
          return k.pr === 1 ? Promise.reject(new Error('redis is down')) : Promise.resolve();
        },
      });
      await claim(key());

      expect((await statusOf(key(), 'succeeded')).status).toBe('succeeded');
      await waitFor(() => Promise.resolve(asked.length === 2 ? true : undefined), 'both tried');
    });

    it('gives a run run again a job id of its own, and the same one every time for the same count', () => {
      const k = key();
      expect(reviewJobId(k, 0)).toBe(reviewJobId(k));
      expect(reviewJobId(k, 1)).not.toBe(reviewJobId(k));
      expect(reviewJobId(k, 1)).not.toBe(reviewJobId(k, 2));
      expect(reviewJobId(k, 2)).toBe(reviewJobId(k, 2));
    });

    it('queues a run again as one more job, even after the first finished', async () => {
      await claim(key());
      startWorker();
      await statusOf(key(), 'succeeded');
      expect(executed).toHaveLength(1);

      const again = await runs.requeue(key());
      await queue.enqueue(key(), again?.reruns ?? 0);

      await waitFor(() => Promise.resolve(executed.length === 2 ? true : undefined), 'run twice');
      expect((await statusOf(key(), 'succeeded')).reruns).toBe(1);
    });
  });

  describe('how many reviews of one repo run at once', () => {
    const of = (repo: string, pr: number): ReviewKey => ({ repo, pr, headSha: sha(pr) });
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let slots: RepoSlots;
    beforeEach(() => {
      slots = new RepoSlots(redis, prefix);
    });
    /** The slot is given back just after the run is recorded as finished, so wait for it. */
    const released = (repo = 'host') =>
      waitFor(
        async () => ((await slots.taken(repo)) === 0 ? true : undefined),
        'the slots given back',
      );

    /** An executor that takes `ms`, and notes how many of each repo ran together and when each ended. */
    const timed = (ms: number) => {
      const running = new Map<string, number>();
      const most = new Map<string, number>();
      const ended: string[] = [];
      const executor: ReviewExecutor = async ({ run }) => {
        const now = (running.get(run.repo) ?? 0) + 1;
        running.set(run.repo, now);
        most.set(run.repo, Math.max(most.get(run.repo) ?? 0, now));
        await sleep(ms);
        running.set(run.repo, (running.get(run.repo) ?? 1) - 1);
        ended.push(`${run.repo}#${String(run.pr)}`);
        return { status: 'succeeded' };
      };
      return { executor, most, ended };
    };

    it('runs no more of a repo’s reviews at once than its limit, and finishes them all', async () => {
      const { executor, most } = timed(80);
      startWorker({ executor, concurrency: 6, perRepo: { limit: 2, slots }, slotRetryMs: 20 });
      for (let n = 1; n <= 6; n += 1) await claim(of('host', n));

      for (let n = 1; n <= 6; n += 1) await statusOf(of('host', n), 'succeeded');
      expect(most.get('host')).toBeLessThanOrEqual(2);
      await released();
    });

    it('reads the repo’s limit again for each review, so a change applies to the next ones', async () => {
      let limit = 1;
      const { executor, most } = timed(80);
      startWorker({
        executor,
        concurrency: 6,
        perRepo: { limit: () => limit, slots },
        slotRetryMs: 20,
      });
      for (let n = 1; n <= 3; n += 1) await claim(of('host', n));
      for (let n = 1; n <= 3; n += 1) await statusOf(of('host', n), 'succeeded');
      expect(most.get('host')).toBe(1);
      await released();

      // Raised while the worker runs: three more reviews of the repo now run together.
      limit = 3;
      for (let n = 4; n <= 6; n += 1) await claim(of('host', n));
      for (let n = 4; n <= 6; n += 1) await statusOf(of('host', n), 'succeeded');
      expect(most.get('host')).toBeGreaterThan(1);
      expect(most.get('host')).toBeLessThanOrEqual(3);
      await released();
    });

    it('does not let 20 PRs of one repo delay a PR of another', async () => {
      const { executor, ended } = timed(100);
      startWorker({ executor, concurrency: 4, perRepo: { limit: 2, slots }, slotRetryMs: 20 });
      for (let n = 1; n <= 20; n += 1) await claim(of('host', n));
      // cart's PR comes last, behind all of host's.
      await claim(of('cart', 1));

      await statusOf(of('cart', 1), 'succeeded');
      // host needs ten rounds of two; cart did not wait behind all of them.
      expect(ended.filter((e) => e.startsWith('host')).length).toBeLessThan(18);
      for (let n = 1; n <= 20; n += 1) await statusOf(of('host', n), 'succeeded');
    }, 30_000);

    it('lets other repos use the slots a busy repo leaves, up to the worker’s own limit', async () => {
      const { executor, most } = timed(120);
      startWorker({ executor, concurrency: 4, perRepo: { limit: 1, slots }, slotRetryMs: 20 });
      for (const [repo, n] of [
        ['host', 1],
        ['host', 2],
        ['cart', 1],
        ['cart', 2],
        ['catalog', 1],
      ] as const)
        await claim(of(repo, n));
      for (const [repo, n] of [
        ['host', 1],
        ['host', 2],
        ['cart', 1],
        ['cart', 2],
        ['catalog', 1],
      ] as const)
        await statusOf(of(repo, n), 'succeeded');
      expect([...most.values()].every((n) => n <= 1)).toBe(true);
    });

    it('waits the retry time before it asks for a slot again, not at once', async () => {
      const started = new Map<number, number>();
      startWorker({
        executor: async ({ run }) => {
          started.set(run.pr, Date.now());
          await sleep(30);
          return { status: 'succeeded' };
        },
        concurrency: 2,
        perRepo: { limit: 1, slots },
        slotRetryMs: 300,
      });
      await claim(of('host', 1));
      await claim(of('host', 2));

      await statusOf(of('host', 1), 'succeeded');
      await statusOf(of('host', 2), 'succeeded');
      // The second was refused while the first ran, and came back no sooner than the retry time.
      const gap = Math.abs((started.get(2) ?? 0) - (started.get(1) ?? 0));
      expect(gap).toBeGreaterThanOrEqual(250);
    });

    it('adds a random wait to the retry, so a repo’s refused reviews do not all ask again together', async () => {
      const random = vi.spyOn(Math, 'random').mockReturnValue(0.99);
      try {
        const started = new Map<number, number>();
        startWorker({
          executor: async ({ run }) => {
            started.set(run.pr, Date.now());
            await sleep(20);
            return { status: 'succeeded' };
          },
          concurrency: 2,
          perRepo: { limit: 1, slots },
          slotRetryMs: 150,
        });
        await claim(of('host', 1));
        await claim(of('host', 2));
        await statusOf(of('host', 1), 'succeeded');
        await statusOf(of('host', 2), 'succeeded');
        // 150 ms and nearly 150 more.
        const gap = Math.abs((started.get(2) ?? 0) - (started.get(1) ?? 0));
        expect(gap).toBeGreaterThanOrEqual(270);
      } finally {
        random.mockRestore();
      }
    });

    it('is limited across workers, not only within one', async () => {
      const { executor, most } = timed(100);
      for (let i = 0; i < 3; i += 1)
        startWorker({ executor, concurrency: 2, perRepo: { limit: 2, slots }, slotRetryMs: 20 });
      for (let n = 1; n <= 8; n += 1) await claim(of('host', n));
      for (let n = 1; n <= 8; n += 1) await statusOf(of('host', n), 'succeeded');
      expect(most.get('host')).toBeLessThanOrEqual(2);
    });

    it('gives the slot back when the review fails, so the repo’s next review runs', async () => {
      let calls = 0;
      startWorker({
        executor: () => {
          calls += 1;
          return calls === 1
            ? Promise.reject(new UnrecoverableError('nope'))
            : Promise.resolve({ status: 'succeeded' });
        },
        perRepo: { limit: 1, slots },
        slotRetryMs: 20,
      });
      await claim(of('host', 1));
      await claim(of('host', 2));

      await statusOf(of('host', 1), 'failed');
      await statusOf(of('host', 2), 'succeeded');
      await released();
    });

    it('takes no slot while a review waits for its repo’s brain', async () => {
      await scanJobs.register({ repoId: 'host', sha: BASE, type: 'incremental' });
      startWorker({ perRepo: { limit: 1, slots }, slotRetryMs: 20, baseWaitMs: 400 });
      await claim(of('host', 1));

      await waitFor(
        async () => ((await runs.get(of('host', 1)))?.status === 'waiting' ? true : undefined),
        'a waiting run',
      );
      expect(await slots.taken('host')).toBe(0);
      await statusOf(of('host', 1), 'succeeded');
      await released();
    });

    it('gives the slot back for a run that was replaced while it waited for a slot', async () => {
      const gate: { open: () => void } = { open: () => undefined };
      const held = new Promise<void>((resolve) => {
        gate.open = resolve;
      });
      const seen: number[] = [];
      startWorker({
        executor: async ({ run }) => {
          seen.push(run.pr);
          if (run.pr === 1) await held;
          return { status: 'succeeded' };
        },
        perRepo: { limit: 1, slots },
        slotRetryMs: 30,
      });
      await claim(of('host', 1));
      await waitFor(
        () => Promise.resolve(seen.includes(1) ? true : undefined),
        'the first running',
      );
      await claim(of('host', 2));
      // PR 2 is waiting for the slot; a newer head of the same PR replaces it.
      await sleep(60);
      await claim({ ...of('host', 2), headSha: sha(222) });
      gate.open();

      await statusOf(of('host', 1), 'succeeded');
      await statusOf({ ...of('host', 2), headSha: sha(222) }, 'succeeded');
      expect(await runs.get(of('host', 2))).toMatchObject({ status: 'superseded' });
      await released();
    });

    it('is no limit at all when it is not set, as before', async () => {
      const { executor, most } = timed(80);
      startWorker({ executor, concurrency: 6 });
      for (let n = 1; n <= 6; n += 1) await claim(of('host', n));
      for (let n = 1; n <= 6; n += 1) await statusOf(of('host', n), 'succeeded');
      expect(most.get('host')).toBeGreaterThan(2);
    });
  });
});
