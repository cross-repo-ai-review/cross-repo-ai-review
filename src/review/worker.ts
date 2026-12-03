import type { FailOn } from '../config/gate-values.js';
import { read, type Live } from '../lib/live-value.js';
import { DelayedError, UnrecoverableError, Worker, type ConnectionOptions, type Job } from 'bullmq';
import type { Logger } from 'pino';
import type { Verdict } from '../brain/impact.js';
import { MAX_MODEL_CALLS, totalsOf, type ModelCall } from './agent/calls.js';
import type { BrainStore } from '../brain/store.js';
import { failureOf, isPermanent } from '../jobs/scan-worker.js';
import { githubWait } from '../jobs/github-wait.js';
import type { ScanJobs } from '../jobs/scan-jobs.js';
import { QUEUE_PREFIX } from '../jobs/scan-queue.js';
import { REVIEW_QUEUE } from './queue.js';
import type { PrRef } from './conflicts.js';
import type { PrDelta } from './delta.js';
import { reviewKeySchema, type ReviewKey, type ReviewRunDoc, type ReviewStatus } from './runs.js';
import type { ReviewRuns } from './runs.js';
import type { RepoSlots } from './repo-slots.js';
import { baseState, pinForRun } from './snapshot.js';

/** How long a review that found its repo's slots taken waits before it asks again. */
const SLOT_RETRY_MS = 1_000;
/** A slot outlives the job timeout by this much, so it never runs out under a review that is still going. */
const SLOT_LEASE_SLACK_MS = 60_000;

/** How often a run that waits for the PR repo's brain looks again. */
const WAIT_POLL_MS = 15_000;

export interface ReviewResult {
  status: Extract<ReviewStatus, 'succeeded' | 'skipped' | 'failed'>;
  verdict?: Verdict;
  reason?: { code: string; message: string };
  /** Calls made to a model, for the cost record. */
  modelCalls?: ModelCall[];
  repoReview?: 'skipped' | 'loaded' | 'unreadable' | 'ran';
  reviewPromptHash?: string;
  repoReviewNote?: string;
  /** The error code of a model step that failed; the review still succeeded on the scan alone. */
  aiFailed?: string;
  /** What the PR does to the contracts around it; see `PrDelta`. */
  delta?: PrDelta;
  /** The other open PRs this review compared itself with and found in conflict. */
  conflictsWith?: PrRef[];
  /** The open PRs this review found it depends on. */
  dependsOn?: PrRef[];
  /** A repo in blocking mode would have failed this review, whatever mode the repo is in. */
  wouldBlock?: boolean;
  /** What made the check fail in blocking mode, whether or not an override let it through. */
  blockedBy?: FailOn[];
  /** Other open PRs whose finished review is out of date now; each is run again once. */
  rerun?: PrRef[];
}

/** What a run does once its snapshot is pinned; the review steps plug in here. */
export type ReviewExecutor = (input: {
  run: ReviewRunDoc;
  signal: AbortSignal;
}) => Promise<ReviewResult>;

export interface ReviewWorkerOptions {
  connection: ConnectionOptions;
  runs: ReviewRuns;
  store: BrainStore;
  scanJobs: ScanJobs;
  executor: ReviewExecutor;
  logger: Logger;
  prefix?: string;
  /** Reviews this worker runs at once. */
  concurrency: number;
  /** Longest a run waits for the PR repo's brain to reach the PR base, counted from the claim. */
  baseWaitMs: Live<number>;
  /** Longest one run may execute before it is stopped and retried. */
  jobTimeoutMs: Live<number>;
  /**
   * How many reviews of one repo run at once, across every worker, and where the slots are kept.
   * Without it a repo is limited only by `concurrency`.
   */
  perRepo?: { limit: Live<number>; slots: RepoSlots };
  /** How long a review that found its repo's slots taken waits before it asks again (jittered up to double). */
  slotRetryMs?: number;
  /** For tests: how often a waiting run looks again. */
  waitPollMs?: number;
  /**
   * Runs a finished review of another PR again (back to `pending` and onto the queue). Called after
   * this run's result is stored, so the re-run sees it. A failure is logged, not a reason to fail.
   */
  requeue?: (key: ReviewKey) => Promise<void>;
  /**
   * Called once, when a run first starts to wait for the brain, to post the *waiting* check. It
   * must not throw: a failure there never stops the review.
   */
  onWaiting?: (run: ReviewRunDoc) => Promise<void>;
}

export interface ReviewWorker {
  worker: Worker;
  close(graceMs?: number): Promise<void>;
}

/**
 * Takes claimed runs (architecture: PR review flow, steps 3 on). A run holds while the PR
 * repo's brain is behind the PR base and being updated, for at most `baseWaitMs`; then it pins
 * the current version of every brain and executes. A run that was superseded or cancelled
 * meanwhile is dropped without work.
 */
export function createReviewWorker(options: ReviewWorkerOptions): ReviewWorker {
  const { runs, store, scanJobs, executor, logger } = options;
  const shutdown = new AbortController();
  const pollMs = options.waitPollMs ?? WAIT_POLL_MS;

  const processJob = async (job: Job, token?: string): Promise<void> => {
    const parsed = reviewKeySchema.safeParse(job.data);
    if (!parsed.success) throw new UnrecoverableError('The job does not describe a review run');
    const key = parsed.data;
    const log = logger.child({ jobId: job.id, repo: key.repo, pr: key.pr, headSha: key.headSha });

    const run = await runs.get(key);
    if (run === undefined || !['pending', 'waiting', 'running'].includes(run.status)) {
      log.info({ status: run?.status }, 'review run is no longer open, dropping it');
      return;
    }

    const state = await baseState(store, scanJobs, run);
    const remainingMs = read(options.baseWaitMs) - (Date.now() - run.createdAt.getTime());
    if (state === 'waiting' && remainingMs > 0 && token !== undefined) {
      const advanced = await runs.advance(key, 'waiting');
      if (run.status !== 'waiting' && advanced !== undefined) await options.onWaiting?.(advanced);
      log.info({ remainingMs }, 'the brain is behind the PR base, waiting for it');
      await job.moveToDelayed(Date.now() + Math.min(pollMs, remainingMs), token);
      throw new DelayedError();
    }

    // One repo's reviews take at most their share of the slots, across every worker. A review that
    // finds them taken goes back on the queue for a moment instead of waiting in a slot, so the
    // reviews of other repos behind it are not held up. Waiting for the base above takes no slot.
    const perRepo = options.perRepo;
    const holder = job.id ?? run.repo;
    if (perRepo !== undefined) {
      const limit = read(perRepo.limit);
      const lease = read(options.jobTimeoutMs) + SLOT_LEASE_SLACK_MS;
      if (!(await perRepo.slots.acquire(run.repo, holder, limit, lease))) {
        const retryMs = options.slotRetryMs ?? SLOT_RETRY_MS;
        log.debug({ repo: run.repo, limit }, 'the repo has its share of reviews running, waiting');
        // Jittered, so reviews of one repo do not all ask again at the same moment.
        await job.moveToDelayed(Date.now() + retryMs + Math.floor(Math.random() * retryMs), token);
        throw new DelayedError();
      }
    }
    try {
      const started = await runs.advance(key, 'running', {
        brainVersions: await pinForRun(store, run),
        brainBehind: state !== 'ready',
        reviewNo: await runs.reviewNoFor(key),
      });
      if (started === undefined) {
        log.info('review run was replaced or cancelled while waiting');
        return;
      }

      try {
        const began = Date.now();
        const result = await executor({
          run: started,
          signal: AbortSignal.any([
            AbortSignal.timeout(read(options.jobTimeoutMs)),
            shutdown.signal,
          ]),
        });
        await runs.advance(key, result.status, {
          reason: result.reason,
          verdict: result.verdict,
          repoReview: result.repoReview,
          reviewPromptHash: result.reviewPromptHash,
          repoReviewNote: result.repoReviewNote,
          aiFailed: result.aiFailed,
          delta: result.delta,
          conflictsWith: result.conflictsWith,
          dependsOn: result.dependsOn,
          wouldBlock: result.wouldBlock,
          blockedBy: result.blockedBy,
          durationMs: Date.now() - began,
          ...(result.modelCalls !== undefined &&
            result.modelCalls.length > 0 && {
              modelCalls: result.modelCalls.slice(0, MAX_MODEL_CALLS),
              // Over every call, also those past the cap on what is kept.
              tokens: totalsOf(result.modelCalls),
            }),
        });
        log.info({ status: result.status, brainBehind: state !== 'ready' }, 'review run finished');
        for (const other of result.status === 'succeeded' ? (result.rerun ?? []) : []) {
          try {
            await options.requeue?.({ repo: other.repo, pr: other.pr, headSha: other.headSha });
          } catch (error) {
            log.warn({ err: error, other }, 'the review of another PR could not be run again');
          }
        }
      } catch (error) {
        // GitHub limited a request and said when to try again: wait exactly that long, no attempt spent.
        const wait = token === undefined ? undefined : githubWait(error, job.timestamp);
        if (wait !== undefined) {
          log.info(
            { waitMs: wait },
            'GitHub is limiting requests, waiting until it says to try again',
          );
          await job.moveToDelayed(Date.now() + wait, token);
          throw new DelayedError();
        }
        const permanent = isPermanent(error);
        const final = permanent || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        const failure = failureOf(error);
        // A retry starts from `running`, which is still open; only the last attempt ends the run.
        if (final) await runs.advance(key, 'failed', { reason: failure });
        log.warn({ code: failure.code, final }, 'review run failed');
        throw permanent && !(error instanceof UnrecoverableError)
          ? new UnrecoverableError(failure.message)
          : error;
      }
    } finally {
      if (perRepo !== undefined)
        await perRepo.slots.release(run.repo, holder).catch((error: unknown) => {
          log.warn({ err: error }, 'a review slot could not be given back; it runs out by itself');
        });
    }
  };

  const worker = new Worker(REVIEW_QUEUE, processJob, {
    connection: options.connection,
    prefix: options.prefix ?? QUEUE_PREFIX,
    concurrency: options.concurrency,
  });
  worker.on('error', (err) => {
    logger.warn({ err }, 'review worker error');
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
