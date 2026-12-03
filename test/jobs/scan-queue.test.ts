import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import type { Checkout, CloneOptions } from '../../src/git/clone.js';
import { GitCloneFailedError, GitUrlRejectedError } from '../../src/git/errors.js';
import { GitHubApiUnavailableError } from '../../src/hosts/errors.js';
import { BrainLockedError } from '../../src/brain/errors.js';
import { createQueueConnection } from '../../src/jobs/redis.js';
import { ScanJobs, type ScanJobDoc, type ScanKey } from '../../src/jobs/scan-jobs.js';
import { ScanQueue, SCAN_QUEUE, scanJobId } from '../../src/jobs/scan-queue.js';
import {
  createScanWorker,
  failureOf,
  isPermanent,
  type ScanWorker,
} from '../../src/jobs/scan-worker.js';
import { createLogger } from '../../src/lib/logger.js';
import { AppError, ValidationError } from '../../src/lib/errors.js';
import { ScanAbortedError } from '../../src/services/scan-errors.js';
import { createScanService, type ScanOutcome, type ScanService } from '../../src/services/scan.js';
import { removeTrees, writeTree } from '../helpers/fixture-dir.js';
import { connectRedis, dropPrefix, REDIS_URL, uniquePrefix, waitFor } from '../helpers/redis.js';
import { passthroughHosts } from '../helpers/hosts.js';
import { mfeHost, mfeRemote } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

const logger = createLogger('silent');
const POLICY = { allowedGitHosts: ['github.com'] };
const sha = (n: number) => n.toString(16).padStart(40, '0');
const key = (n = 1, repoId = 'host'): ScanKey => ({ repoId, sha: sha(n), type: 'full' });

describe('scan queue and worker', () => {
  let replSet: MongoMemoryReplSet;
  let mongo: MongoClient;
  let redis: Redis;
  let db: Db;
  let store: BrainStore;
  let jobs: ScanJobs;
  let prefix: string;
  let queue: ScanQueue;
  const workers: ScanWorker[] = [];
  const extraQueues: Queue[] = [];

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
    db = mongo.db('queue');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    jobs = new ScanJobs(db);
    prefix = uniquePrefix();
    queue = new ScanQueue({
      connection: createQueueConnection(REDIS_URL, logger),
      jobs,
      prefix,
      attempts: 3,
      backoffMs: 20,
    });
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((w) => w.close(50)));
    await Promise.all(extraQueues.splice(0).map((q) => q.close()));
    await queue.close();
    await dropPrefix(redis, prefix);
  });

  /** A worker around a scanner; the scanner is whatever a test needs it to be. */
  function startWorker(
    scanner: ScanService,
    extra: Partial<Parameters<typeof createScanWorker>[0]> = {},
  ): ScanWorker {
    const worker = createScanWorker({
      connection: createQueueConnection(REDIS_URL, logger),
      jobs,
      scanner,
      logger,
      prefix,
      concurrency: 2,
      jobTimeoutMs: 10_000,
      ...extra,
    });
    workers.push(worker);
    return worker;
  }
  const outcome = (version = 1): ScanOutcome => ({
    version,
    created: true,
    counts: { exposes: 1, consumes: 0, problems: 0 },
    index: {
      ran: true,
      passes: 1,
      written: { upserted: 0, deleted: 0, unchanged: 0 },
      reports: [],
    },
  });
  /** A scanner that records its calls and does what `act` says for each. */
  function scripted(act: (call: number, k: ScanKey, signal?: AbortSignal) => Promise<ScanOutcome>) {
    const calls: ScanKey[] = [];
    const scanner: ScanService = {
      scan: (k, signal) => {
        calls.push(k);
        return act(calls.length, k, signal);
      },
    };
    return { scanner, calls };
  }
  const finished = (k: ScanKey, status: ScanJobDoc['status'] = 'succeeded') =>
    waitFor(async () => {
      const job = await jobs.get(k);
      return job?.status === status ? job : undefined;
    }, `${k.repoId} to be ${status}`);

  describe('enqueue', () => {
    it('records the scan as queued and puts it on the queue once', async () => {
      const result = await queue.enqueue(key());
      expect(result).toMatchObject({ accepted: true, job: { status: 'queued', attempts: 0 } });
      expect(await queue.depth()).toBe(1);
    });

    it('queues one scan however many times and however concurrently it is asked for', async () => {
      const results = await Promise.all(Array.from({ length: 8 }, () => queue.enqueue(key())));
      expect(results.every((r) => r.accepted)).toBe(true);
      expect(await queue.depth()).toBe(1);
      expect(await db.collection(COLLECTIONS.scanJobs).countDocuments()).toBe(1);
    });

    it('treats a different commit, type or repo as a different scan', async () => {
      await queue.enqueue(key(1));
      await queue.enqueue(key(2));
      await queue.enqueue({ ...key(1), type: 'incremental' });
      await queue.enqueue(key(1, 'cart'));
      expect(await queue.depth()).toBe(4);
      expect(new Set([key(1), key(2), key(1, 'cart')].map(scanJobId)).size).toBe(3);
    });

    it.each([
      ['a branch instead of a commit', { ...key(), sha: 'main' }],
      ['a short commit id', { ...key(), sha: 'abc1234' }],
      ['a repo id that could break a contract id', { ...key(), repoId: 'a:b' }],
      ['an unknown type', { ...key(), type: 'nightly' as never }],
    ])('refuses %s, and records nothing', async (_name, bad) => {
      await expect(queue.enqueue(bad)).rejects.toBeInstanceOf(ValidationError);
      expect(await queue.depth()).toBe(0);
      expect(await db.collection(COLLECTIONS.scanJobs).countDocuments()).toBe(0);
    });

    it('puts a scan back on the queue that the queue lost, when it is asked for again', async () => {
      // The record was written and the process died before the queue was told.
      await jobs.register(key());
      expect(await queue.depth()).toBe(0);
      expect(await queue.enqueue(key())).toMatchObject({ accepted: true });
      expect(await queue.depth()).toBe(1);
    });
  });

  describe('a worker', () => {
    it('runs a queued scan and records the result', async () => {
      const { scanner, calls } = scripted(() => Promise.resolve(outcome(7)));
      startWorker(scanner);
      await queue.enqueue(key());

      const job = await finished(key());
      expect(job).toMatchObject({ attempts: 1, brainVersion: 7 });
      expect(job.error).toBeUndefined();
      expect(job.startedAt).toBeInstanceOf(Date);
      expect(job.finishedAt).toBeInstanceOf(Date);
      expect(calls).toEqual([key()]);
      // The record says succeeded a moment before the queue lets go of the job: wait for it.
      await waitFor(async () => ((await queue.depth()) === 0 ? true : undefined), 'an empty queue');
    });

    describe('what follows a scan', () => {
      it('is told the commit and the version once a scan stored a new one', async () => {
        const scanned: { key: ScanKey; version: number }[] = [];
        const { scanner } = scripted(() => Promise.resolve(outcome(7)));
        startWorker(scanner, {
          onScanned: (s) => {
            scanned.push(s);
            return Promise.resolve();
          },
        });
        await queue.enqueue(key());

        await finished(key());
        // The scan is marked done first and the hook runs right after it, so wait for the hook.
        await waitFor(() => Promise.resolve(scanned.length > 0 ? true : undefined), 'the hook');
        expect(scanned).toEqual([{ key: key(), version: 7 }]);
      });

      it('is not told of a scan that stored nothing new', async () => {
        const scanned: unknown[] = [];
        const { scanner } = scripted(() => Promise.resolve({ ...outcome(3), created: false }));
        startWorker(scanner, {
          onScanned: (s) => {
            scanned.push(s);
            return Promise.resolve();
          },
        });
        await queue.enqueue(key());

        await finished(key());
        expect(scanned).toEqual([]);
      });

      it('does not fail the scan when it fails, and the worker goes on', async () => {
        let calls = 0;
        const { scanner, calls: scans } = scripted(() => Promise.resolve(outcome(++calls)));
        const worker = startWorker(scanner, {
          onScanned: () => Promise.reject(new Error('mongo blip')),
        });
        const failed: string[] = [];
        worker.worker.on('failed', (_job, error) => failed.push(error.message));
        await queue.enqueue(key());
        await queue.enqueue(key(2, 'other'));

        const first = await finished(key());
        expect(first.error).toBeUndefined();
        await finished(key(2, 'other'));
        // It was not retried: a scan that succeeded is not run again because of what follows it.
        // (A retry would come after the 20 ms backoff, so give it time to show.)
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(scans).toHaveLength(2);
        // And the queue saw no failure: the job is done, not failed and retried.
        expect(failed).toEqual([]);
        const job = await jobs.get(key());
        expect(job).toMatchObject({ status: 'succeeded', attempts: 1 });
        expect(job?.error).toBeUndefined();
      });
    });

    it('does not run a scan that already succeeded when it is asked for again', async () => {
      const { scanner, calls } = scripted(() => Promise.resolve(outcome()));
      startWorker(scanner);
      await queue.enqueue(key());
      await finished(key());

      expect(await queue.enqueue(key())).toMatchObject({
        accepted: false,
        job: { status: 'succeeded' },
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(calls).toHaveLength(1);
    });

    it('runs a finished scan again when forced', async () => {
      const { scanner, calls } = scripted((call) => Promise.resolve(outcome(call)));
      startWorker(scanner);
      await queue.enqueue(key());
      await finished(key());

      expect(await queue.enqueue(key(), { force: true })).toMatchObject({ accepted: true });
      await waitFor(
        async () => ((await jobs.get(key()))?.brainVersion === 2 ? true : undefined),
        'second run',
      );
      expect(calls).toHaveLength(2);
    });

    it('retries a failure that may pass, shows the error meanwhile, and succeeds', async () => {
      const seenDuringRetry: unknown[] = [];
      const { scanner, calls } = scripted(async (call) => {
        if (call === 2) seenDuringRetry.push(await jobs.get(key()));
        if (call < 3) throw new GitCloneFailedError('https://x', 'network down');
        return outcome();
      });
      startWorker(scanner);
      await queue.enqueue(key());

      const job = await finished(key());
      expect(calls).toHaveLength(3);
      expect(job.attempts).toBe(3);
      expect(job.error).toBeUndefined();
      // On the second attempt the record said so, and still showed why the first one failed.
      expect(seenDuringRetry[0]).toMatchObject({
        status: 'running',
        attempts: 2,
        error: { code: 'GIT_CLONE_FAILED' },
      });
    });

    it('waits between attempts, longer each time', async () => {
      const times: number[] = [];
      const { scanner } = scripted(() => {
        times.push(Date.now());
        return Promise.reject(new GitCloneFailedError('https://x', 'down'));
      });
      const slow = new ScanQueue({
        connection: createQueueConnection(REDIS_URL, logger),
        jobs,
        prefix,
        backoffMs: 200,
      });
      startWorker(scanner);
      await slow.enqueue(key());
      await finished(key(), 'dead');
      await slow.close();

      expect(times).toHaveLength(3);
      // Exponential with up to 50% jitter: at least 100 ms, then at least 200 ms.
      const [first = 0, second = 0, third = 0] = times;
      expect(second - first).toBeGreaterThanOrEqual(95);
      expect(third - second).toBeGreaterThanOrEqual(190);
    });

    it('gives up after the last attempt: the scan is dead, with the reason, and kept for retry', async () => {
      const { scanner, calls } = scripted(() =>
        Promise.reject(new GitCloneFailedError('https://x', 'network down')),
      );
      startWorker(scanner);
      await queue.enqueue(key());

      const job = await finished(key(), 'dead');
      expect(calls).toHaveLength(3);
      expect(job).toMatchObject({
        attempts: 3,
        error: {
          code: 'GIT_CLONE_FAILED',
          message: expect.stringContaining('https://x') as unknown,
        },
      });
      expect(job.finishedAt).toBeInstanceOf(Date);
      expect((await jobs.dead()).map((j) => j.sha)).toEqual([sha(1)]);
      // The failed job stays in the queue's own store for a while, for an admin to look at.
      const holder = new Queue(SCAN_QUEUE, { connection: redis, prefix });
      extraQueues.push(holder);
      // The record says dead a moment before the queue marks the job failed: wait for that.
      await waitFor(
        async () =>
          (await (await holder.getJob(scanJobId(key())))?.getState()) === 'failed'
            ? true
            : undefined,
        'the queue to keep the failed job',
      );
    });

    it.each([
      ['a URL that is refused', () => new GitUrlRejectedError('no')],
      ['a repo that is not registered', () => makeAppError('SCAN_REPO_NOT_FOUND')],
      ['a repo that is too big', () => makeAppError('GIT_REPO_TOO_LARGE')],
      ['a brain that is too big', () => makeAppError('BRAIN_TOO_LARGE')],
    ])('does not retry %s', async (_name, fail) => {
      const { scanner, calls } = scripted(() => Promise.reject(fail()));
      startWorker(scanner);
      await queue.enqueue(key());

      const job = await finished(key(), 'dead');
      expect(calls).toHaveLength(1);
      expect(job.attempts).toBe(1);
      expect(job.error?.code).toBeTruthy();
    });

    it('lets a dead scan be run again by an admin', async () => {
      let broken = true;
      const { scanner, calls } = scripted(() =>
        broken ? Promise.reject(new GitUrlRejectedError('refused')) : Promise.resolve(outcome(3)),
      );
      startWorker(scanner);
      await queue.enqueue(key());
      await finished(key(), 'dead');
      // Not queued again by itself...
      expect(await queue.enqueue(key())).toMatchObject({
        accepted: false,
        job: { status: 'dead' },
      });

      broken = false;
      expect(await queue.enqueue(key(), { force: true })).toMatchObject({ accepted: true });
      const job = await finished(key());
      expect(job).toMatchObject({ brainVersion: 3, attempts: 1 });
      expect(job.error).toBeUndefined();
      expect(calls).toHaveLength(2);
    });

    it('runs no more scans at once than its concurrency', async () => {
      let running = 0;
      let peak = 0;
      const { scanner } = scripted(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 80));
        running -= 1;
        return outcome();
      });
      startWorker(scanner, { concurrency: 2 });
      for (let n = 1; n <= 6; n += 1) await queue.enqueue(key(n));
      for (let n = 1; n <= 6; n += 1) await finished(key(n));
      expect(peak).toBe(2);
    });

    it('stops a scan that runs too long and retries it', async () => {
      const { scanner, calls } = scripted(async (call, _k, signal) => {
        if (call === 1) {
          await new Promise((_resolve, reject) =>
            signal?.addEventListener('abort', () => {
              reject(new ScanAbortedError());
            }),
          );
        }
        return outcome();
      });
      startWorker(scanner, { jobTimeoutMs: 100 });
      await queue.enqueue(key());

      const job = await finished(key());
      expect(calls).toHaveLength(2);
      expect(job.attempts).toBe(2);
    });

    it('reads the longest scan again for each scan, so a change applies to the next one', async () => {
      let timeoutMs = 60_000;
      const aborted: number[] = [];
      const { scanner, calls } = scripted(async (call, _k, signal) => {
        // The first scan finishes. Later ones wait until they are told to stop.
        if (call === 1) return outcome();
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => {
            aborted.push(call);
            resolve();
          });
        });
        throw new ScanAbortedError();
      });
      startWorker(scanner, { jobTimeoutMs: () => timeoutMs });

      await queue.enqueue(key(1));
      await finished(key(1));
      expect(aborted).toEqual([]);

      // Shortened while the worker runs: the next scan is stopped after 100 ms, not 60 s.
      timeoutMs = 100;
      await queue.enqueue(key(2));
      await waitFor(
        () => Promise.resolve(aborted.length > 0 ? true : undefined),
        'the scan to be stopped',
      );
      expect(aborted[0]).toBe(2);
      expect(calls.map((c) => c.sha)).toContain(sha(2));
    });

    it('on shutdown, tells a scan that overstays the grace period to stop, and another worker finishes it', async () => {
      const { scanner, calls } = scripted(async (call, _k, signal) => {
        if (call > 1) return outcome();
        await new Promise((_resolve, reject) =>
          signal?.addEventListener('abort', () => {
            reject(new ScanAbortedError());
          }),
        );
        return outcome();
      });
      const first = startWorker(scanner);
      await queue.enqueue(key());
      await waitFor(
        () => Promise.resolve(calls.length > 0 ? true : undefined),
        'the scan to start',
      );

      await first.close(50);
      expect(await jobs.get(key())).toMatchObject({
        status: 'queued',
        error: { code: 'SCAN_ABORTED' },
      });

      startWorker(scanner);
      await finished(key());
      expect(calls).toHaveLength(2);
    });

    it('takes over a scan whose worker died', async () => {
      // A worker that never renews its lock on a job is what a killed one looks like.
      // Hangs until told to stop, as a scan stuck in a clone would.
      const hung = scripted(
        (_call, _k, signal) =>
          new Promise<ScanOutcome>((_resolve, reject) =>
            signal?.addEventListener('abort', () => {
              reject(new ScanAbortedError());
            }),
          ),
      );
      startWorker(hung.scanner, {
        // One slot, taken by the hung job: it cannot pick its own stalled job up again.
        concurrency: 1,
        skipLockRenewal: true,
        lockDurationMs: 300,
        stalledIntervalMs: 100,
      });
      await queue.enqueue(key());
      await waitFor(
        () => Promise.resolve(hung.calls.length > 0 ? true : undefined),
        'the first worker to start',
      );

      const healthy = scripted(() => Promise.resolve(outcome(5)));
      startWorker(healthy.scanner, { lockDurationMs: 300, stalledIntervalMs: 100 });
      const job = await finished(key());
      expect(job.brainVersion).toBe(5);
      expect(healthy.calls).toHaveLength(1);
    }, 30_000);

    it('waits out a locked brain however long it takes, without using up its attempts', async () => {
      // Five times locked, with 3 attempts allowed: only waits that are not failures get through.
      const locked = new BrainLockedError('host', new Date(Date.now() + 150));
      const { scanner, calls } = scripted((call) =>
        call <= 5 ? Promise.reject(locked) : Promise.resolve(outcome(7)),
      );
      startWorker(scanner, { lockWaitMaxMs: 80 });
      await queue.enqueue(key());

      const job = await finished(key());
      expect(job).toMatchObject({ brainVersion: 7, attempts: 1 });
      expect(calls).toHaveLength(6);
    }, 30_000);

    it('waits as long as GitHub says when it limits the scan, without using up its attempts', async () => {
      const limited = new GitHubApiUnavailableError(
        'it is limiting requests',
        new Date(Date.now() + 100),
      );
      const { scanner, calls } = scripted((call) =>
        call <= 4 ? Promise.reject(limited) : Promise.resolve(outcome(9)),
      );
      startWorker(scanner);
      await queue.enqueue(key());
      const job = await finished(key());
      expect(job).toMatchObject({ brainVersion: 9, attempts: 1 });
      expect(calls).toHaveLength(5);
    }, 30_000);

    it('waits for a lock only so many times, then fails as before', async () => {
      const { scanner, calls } = scripted(() => Promise.reject(new BrainLockedError('host')));
      startWorker(scanner, { lockWaitMaxMs: 30, maxLockWaits: 2 });
      await queue.enqueue(key());

      const job = await finished(key(), 'dead');
      expect(job).toMatchObject({ attempts: 3, error: { code: 'BRAIN_LOCKED' } });
      // Two waits, then the three attempts.
      expect(calls).toHaveLength(5);
    }, 30_000);

    it('records a scan as dead when every worker that takes it dies', async () => {
      const hang = (_call: number, _k: ScanKey, signal?: AbortSignal) =>
        new Promise<ScanOutcome>((_resolve, reject) =>
          signal?.addEventListener('abort', () => {
            reject(new ScanAbortedError());
          }),
        );
      const dying = {
        concurrency: 1,
        skipLockRenewal: true,
        lockDurationMs: 200,
        stalledIntervalMs: 100,
      };
      startWorker(scripted(hang).scanner, dying);
      startWorker(scripted(hang).scanner, dying);
      await queue.enqueue(key());

      const job = await finished(key(), 'dead');
      expect(job.error).toMatchObject({ code: 'SCAN_STALLED' });
    }, 30_000);

    it('fails a job that does not describe a scan, without running anything', async () => {
      const { scanner, calls } = scripted(() => Promise.resolve(outcome()));
      startWorker(scanner);
      const raw = new Queue(SCAN_QUEUE, { connection: redis, prefix });
      extraQueues.push(raw);
      const bad = await raw.add('scan', { hello: 'world' }, { attempts: 3 });

      await waitFor(
        async () => ((await bad.getState()) === 'failed' ? true : undefined),
        'the job to fail',
      );
      expect(calls).toHaveLength(0);
      expect(await bad.getState()).toBe('failed');
      expect(await db.collection(COLLECTIONS.scanJobs).countDocuments()).toBe(0);
    });

    it('records a job that reached the queue without a record', async () => {
      const { scanner } = scripted(() => Promise.resolve(outcome(2)));
      startWorker(scanner);
      const raw = new Queue(SCAN_QUEUE, { connection: redis, prefix });
      extraQueues.push(raw);
      await raw.add('scan', key());

      expect(await finished(key())).toMatchObject({ brainVersion: 2 });
    });
  });

  describe('with the real scan service', () => {
    const files = {
      host: mfeHost(['Button', 'Card'], ['cart']),
      cart: mfeRemote('cart', ['Button', 'Card'], true),
    };
    const dirs = new Map<string, string>();
    let clones: CloneOptions[];

    beforeEach(async () => {
      clones = [];
      for (const [repoId, tree] of Object.entries(files)) dirs.set(repoId, await writeTree(tree));
      for (const repoId of Object.keys(files))
        await store.registerRepo({
          repoId,
          host: 'github',
          gitUrl: `https://github.com/acme/${repoId}.git`,
          trackedBranch: 'main',
        });
    });

    const realScanner = (clone?: (o: CloneOptions) => Promise<Checkout>) =>
      createScanService(() => Promise.resolve(store), {
        policy: POLICY,
        hosts: passthroughHosts().hosts,
        clone:
          clone ??
          ((options: CloneOptions): Promise<Checkout> => {
            clones.push(options);
            const repoId = /acme\/(.+)\.git$/.exec(options.url)?.[1] ?? '';
            return Promise.resolve({
              dir: dirs.get(repoId) ?? '',
              sha: options.ref ?? '',
              url: options.url,
              dispose: () => Promise.resolve(),
            });
          }),
      });

    it('scans repos from the queue into one linked brain, in whatever order they finish', async () => {
      startWorker(realScanner(), { concurrency: 2 });
      await queue.enqueue(key(1, 'host'));
      await queue.enqueue(key(2, 'cart'));
      await finished(key(1, 'host'));
      await finished(key(2, 'cart'));

      expect((await store.currentVersions()).map((v) => [v.repoId, v.commitSha])).toEqual([
        ['cart', sha(2)],
        ['host', sha(1)],
      ]);
      expect(await store.indexBuiltFrom()).toEqual({ cart: 1, host: 1 });
      const entry = await store.consumersOf('host:component:./ui#Button');
      expect([...new Set(entry?.consumers.map((c) => c.repo))]).toEqual(['cart']);
      expect(clones.map((c) => c.ref).sort()).toEqual([sha(1), sha(2)]);
    });

    it('waits for a scan’s busy brain without using attempts, and stores it once', async () => {
      let release = (): void => undefined;
      const busy = store.updateBrain(
        'host',
        { targetSha: sha(9) },
        () => new Promise<void>((r) => (release = r)),
      );
      startWorker(realScanner(), { lockWaitMaxMs: 100 });
      await queue.enqueue(key(1, 'host'));
      await waitFor(
        async () => ((await jobs.get(key(1, 'host')))?.error ? true : undefined),
        'the first attempt to find the brain locked',
      );
      expect(await jobs.get(key(1, 'host'))).toMatchObject({ error: { code: 'BRAIN_LOCKED' } });

      release();
      await busy;
      const job = await finished(key(1, 'host'));
      // Waiting for a lock is not a failed attempt.
      expect(job.attempts).toBe(1);
      expect(
        await db.collection(COLLECTIONS.brainVersions).countDocuments({ repoId: 'host' }),
      ).toBe(1);
    });

    it('stores nothing from a scan that ran out of time', async () => {
      const slowClone = async (options: CloneOptions): Promise<Checkout> => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return {
          dir: dirs.get('host') ?? '',
          sha: options.ref ?? '',
          url: options.url,
          dispose: () => Promise.resolve(),
        };
      };
      startWorker(realScanner(slowClone), { jobTimeoutMs: 100 });
      await queue.enqueue(key(1, 'host'));

      const job = await finished(key(1, 'host'), 'dead');
      expect(job.error?.code).toBe('SCAN_ABORTED');
      expect(await db.collection(COLLECTIONS.brainVersions).countDocuments()).toBe(0);
      expect(await store.getBrain('host')).toMatchObject({ lockOwner: null });
    });
  });
});

describe('telling failures apart', () => {
  it.each([
    ['GIT_URL_REJECTED', true],
    ['GIT_REPO_TOO_LARGE', true],
    ['BRAIN_TOO_LARGE', true],
    ['SCAN_REPO_NOT_FOUND', true],
    ['SCAN_REPO_DISABLED', true],
    ['SCAN_SHA_MISMATCH', true],
    ['SCAN_HOST_UNSUPPORTED', true],
    ['GIT_REPO_URL_UNSUPPORTED', true],
    ['GITHUB_APP_NOT_INSTALLED', true],
    ['GITHUB_APP_AUTH_FAILED', true],
    ['GITHUB_BRANCH_NOT_FOUND', true],
    ['SECRETS_KEY_MISSING', true],
    ['SECRETS_KEY_INVALID', true],
    ['SECRET_DECRYPT_FAILED', true],
    ['GITHUB_API_UNAVAILABLE', false],
    ['GIT_CLONE_FAILED', false],
    ['GIT_CLONE_TIMEOUT', false],
    ['BRAIN_LOCKED', false],
    ['BRAIN_LOCK_LOST', false],
    ['BRAIN_VERSION_CONFLICT', false],
    ['INDEX_UPDATE_STUCK', false],
    ['SCAN_ABORTED', false],
  ])('%s is permanent: %s', (code, permanent) => {
    expect(isPermanent(makeAppError(code))).toBe(permanent);
  });

  it('retries what it does not recognise', () => {
    expect(isPermanent(new Error('connection reset'))).toBe(false);
    expect(failureOf(new Error('connection reset'))).toEqual({
      code: 'INTERNAL',
      message: 'connection reset',
    });
    expect(failureOf('odd')).toEqual({ code: 'INTERNAL', message: 'Unknown error' });
  });
});

function makeAppError(code: string): AppError {
  return new AppError(code, `${code} happened`);
}
