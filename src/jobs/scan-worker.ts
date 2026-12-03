import { read, type Live } from '../lib/live-value.js';
import { DelayedError, UnrecoverableError, Worker, type ConnectionOptions, type Job } from 'bullmq';
import type { Logger } from 'pino';
import { ZodError } from 'zod';
import { BrainLockedError } from '../brain/errors.js';
import { githubWait } from './github-wait.js';
import { AppError } from '../lib/errors.js';
import type { ScanService } from '../services/scan.js';
import { scanKeySchema, type ScanFailure, type ScanJobs, type ScanKey } from './scan-jobs.js';
import { QUEUE_PREFIX, SCAN_QUEUE } from './scan-queue.js';

/**
 * Failures that trying again cannot fix: the same input fails the same way. Everything else
 * (a network error, a lock held by another worker, a database blip, a timeout) is retried.
 */
const PERMANENT_CODES: ReadonlySet<string> = new Set([
  'GIT_URL_REJECTED',
  'GIT_REPO_TOO_LARGE',
  'BRAIN_TOO_LARGE',
  'SCAN_REPO_NOT_FOUND',
  'SCAN_REPO_DISABLED',
  'SCAN_SHA_MISMATCH',
  'SCAN_HOST_UNSUPPORTED',
  'SCAN_OUT_OF_MEMORY',
  // An admin has to fix these: install the App, correct its key, set the master key.
  'GIT_REPO_URL_UNSUPPORTED',
  'GITHUB_APP_NOT_INSTALLED',
  'GITHUB_APP_AUTH_FAILED',
  'GITHUB_BRANCH_NOT_FOUND',
  // Posting a review: the App must be set up and allowed, and the PR or commit must still exist.
  'GITHUB_APP_REQUIRED',
  'GITHUB_PR_NOT_FOUND',
  'GITHUB_COMMIT_NOT_FOUND',
  'SECRETS_KEY_MISSING',
  'SECRETS_KEY_INVALID',
  'SECRET_DECRYPT_FAILED',
  'VALIDATION_FAILED',
]);

/**
 * A scan that finds the brain locked waits for the lock instead of using up its attempts. A live
 * holder usually lets go within a scan's time, so it looks again soon and backs off: 2 s, 4 s,
 * 8 s, up to 15 s, and never later than the holder's lease ends (a holder that died lets go then).
 * A longer cap made the scans queued behind a dead holder each sleep most of a minute after its
 * lease ended, one after another. Waiting a full minute every time cost a minute whenever two scans of one repo met (the
 * worker load check, Bottlenecks).
 */
const LOCK_WAIT_MIN_MS = 2_000;
const LOCK_WAIT_MAX_MS = 15_000;
const LOCK_WAIT_SLACK_MS = 1_000;
/** Waits before the normal retries and dead state apply again; about 10 minutes at the longest, five leases. */
const MAX_LOCK_WAITS = 40;

/** How long a scan waits before it looks at a locked brain again, after `waits` waits. */
export function lockWait(
  waits: number,
  leaseEnds: Date | undefined,
  now: number,
  bounds: { minMs: number; maxMs: number } = { minMs: LOCK_WAIT_MIN_MS, maxMs: LOCK_WAIT_MAX_MS },
): number {
  const backoff = Math.min(bounds.minMs * 2 ** Math.min(waits, 30), bounds.maxMs);
  if (leaseEnds === undefined) return backoff;
  return Math.min(backoff, Math.max(leaseEnds.getTime() - now, 0) + LOCK_WAIT_SLACK_MS);
}

export interface ScanWorkerOptions {
  connection: ConnectionOptions;
  jobs: ScanJobs;
  scanner: ScanService;
  logger: Logger;
  prefix?: string;
  /** Scans this worker runs at once. */
  concurrency: number;
  /** Longest one scan may run before it is stopped and retried. Read for each scan, so a change applies to the next one. */
  jobTimeoutMs: Live<number>;
  /** For tests: how long a job's lock lasts, and how often stalled jobs are looked for. */
  lockDurationMs?: number;
  stalledIntervalMs?: number;
  /** For tests: never renew a job's lock, which is what a crashed worker looks like. */
  skipLockRenewal?: boolean;
  /** For tests: the shortest and longest a scan waits for a locked brain before looking again, and how many times. */
  lockWaitMinMs?: number;
  lockWaitMaxMs?: number;
  maxLockWaits?: number;
  /**
   * Called after a scan succeeded and stored a version it had not held before, so that what depends
   * on the tracked branch can follow (open PR reviews that the new commits make out of date). The
   * scan has succeeded whatever this does: a failure is logged, not retried.
   */
  onScanned?: (scanned: { key: ScanKey; version: number }) => Promise<void>;
}

export interface ScanWorker {
  worker: Worker;
  /**
   * Stops taking jobs and waits for the running ones. After `graceMs` they are told to stop;
   * they fail without storing anything and are retried by another worker.
   */
  close(graceMs?: number): Promise<void>;
}

export function failureOf(error: unknown): ScanFailure {
  if (error instanceof AppError) return { code: error.code, message: error.message };
  if (error instanceof ZodError)
    return {
      code: 'VALIDATION_FAILED',
      message: error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    };
  return { code: 'INTERNAL', message: error instanceof Error ? error.message : 'Unknown error' };
}

export function isPermanent(error: unknown): boolean {
  if (error instanceof UnrecoverableError || error instanceof ZodError) return true;
  return error instanceof AppError && PERMANENT_CODES.has(error.code);
}

/**
 * Runs scan jobs (architecture: Scale, reliability and cost): a bounded number at a time, each
 * with a time limit, retried with backoff when the failure may pass, and recorded in
 * `scan_jobs` as dead when it cannot or the attempts are used up. A worker that dies mid-scan
 * leaves its job to be picked up again by another, because its lock on the job runs out.
 */
export function createScanWorker(options: ScanWorkerOptions): ScanWorker {
  const { jobs, scanner, logger } = options;
  const shutdown = new AbortController();

  const lockWaitMinMs = options.lockWaitMinMs ?? LOCK_WAIT_MIN_MS;
  const lockWaitMaxMs = options.lockWaitMaxMs ?? LOCK_WAIT_MAX_MS;
  const maxLockWaits = options.maxLockWaits ?? MAX_LOCK_WAITS;

  const processJob = async (job: Job, token?: string): Promise<{ version: number }> => {
    const parsed = scanKeySchema.safeParse(job.data);
    if (!parsed.success) throw new UnrecoverableError('The job does not describe a scan');
    const key: ScanKey = parsed.data;
    const attempt = job.attemptsMade + 1;
    const log = logger.child({
      jobId: job.id,
      repoId: key.repoId,
      sha: key.sha,
      type: key.type,
      attempt,
    });

    await jobs.markRunning(key, attempt);
    try {
      const outcome = await scanner.scan(
        key,
        AbortSignal.any([AbortSignal.timeout(read(options.jobTimeoutMs)), shutdown.signal]),
      );
      await jobs.markSucceeded(key, { version: outcome.version });
      log.info(
        {
          version: outcome.version,
          created: outcome.created,
          counts: outcome.counts,
          indexRan: outcome.index.ran,
        },
        'scan finished',
      );
      if (outcome.created) {
        try {
          await options.onScanned?.({ key, version: outcome.version });
        } catch (hookError) {
          log.warn({ err: hookError }, 'what follows a scan did not run');
        }
      }
      return { version: outcome.version };
    } catch (error) {
      // Waits are starts that did not end in a failure; a stalled start counts as one too.
      const waits = job.attemptsStarted - job.attemptsMade - 1;
      // GitHub limited a request and said when to try again: wait exactly that long, no attempt spent.
      const githubMs = token === undefined ? undefined : githubWait(error, job.timestamp);
      if (githubMs !== undefined) {
        await jobs.markFailed(key, failureOf(error), { final: false, attempts: job.attemptsMade });
        log.info(
          { waitMs: githubMs },
          'GitHub is limiting requests, waiting until it says to try again',
        );
        await job.moveToDelayed(Date.now() + githubMs, token);
        throw new DelayedError();
      }
      if (error instanceof BrainLockedError && token !== undefined && waits < maxLockWaits) {
        const wait = lockWait(waits, error.retryAt, Date.now(), {
          minMs: Math.min(lockWaitMinMs, lockWaitMaxMs),
          maxMs: lockWaitMaxMs,
        });
        const failure = failureOf(error);
        await jobs.markFailed(key, failure, { final: false, attempts: job.attemptsMade });
        log.info({ waitMs: wait, waits: waits + 1 }, 'brain is locked, waiting for it');
        await job.moveToDelayed(Date.now() + wait, token);
        throw new DelayedError();
      }
      const permanent = isPermanent(error);
      const final = permanent || attempt >= (job.opts.attempts ?? 1);
      const failure = failureOf(error);
      await jobs.markFailed(key, failure, { final, attempts: attempt });
      log.warn({ code: failure.code, final }, 'scan failed');
      throw permanent && !(error instanceof UnrecoverableError)
        ? new UnrecoverableError(failure.message)
        : error;
    }
  };

  const worker = new Worker(SCAN_QUEUE, processJob, {
    connection: options.connection,
    prefix: options.prefix ?? QUEUE_PREFIX,
    concurrency: options.concurrency,
    ...(options.lockDurationMs !== undefined && { lockDuration: options.lockDurationMs }),
    ...(options.stalledIntervalMs !== undefined && { stalledInterval: options.stalledIntervalMs }),
    ...(options.skipLockRenewal === true && { skipLockRenewal: true }),
  });
  worker.on('error', (err) => {
    logger.warn({ err }, 'scan worker error');
  });
  // A job that stalled too often fails without the processor running, so the processor cannot
  // record it; this does.
  worker.on('failed', (job, err) => {
    if (job === undefined || !err.message.includes('stalled')) return;
    const parsed = scanKeySchema.safeParse(job.data);
    if (!parsed.success) return;
    void jobs
      .markFailed(
        parsed.data,
        { code: 'SCAN_STALLED', message: 'The worker stopped responding while scanning' },
        { final: true, attempts: job.attemptsMade },
      )
      .catch((error: unknown) => {
        logger.warn({ err: error }, 'could not record a stalled scan');
      });
  });

  return {
    worker,
    async close(graceMs = 30_000) {
      const timer = setTimeout(() => {
        shutdown.abort();
      }, graceMs);
      try {
        await worker.close();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
