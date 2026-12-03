import { createHash } from 'node:crypto';
import { Queue, type ConnectionOptions } from 'bullmq';
import { QUEUE_PREFIX, queueStats, type QueueStats } from '../jobs/scan-queue.js';
import { reviewKeySchema, type ReviewKey } from './runs.js';

export const REVIEW_QUEUE = 'review';

const REVIEW_JOB = 'review';
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = 10_000;
const BACKOFF_JITTER = 0.5;
const FAILED_JOB_KEEP_SECONDS = 7 * 24 * 3_600;
const FAILED_JOB_KEEP_COUNT = 1_000;

/** One PR head is always one job id, so a repeated delivery queues nothing new. */
export function reviewJobId(key: ReviewKey, rerun = 0): string {
  // A review run again is one more job, so a finished one does not make the queue ignore it.
  const suffix = rerun > 0 ? `\0${String(rerun)}` : '';
  return createHash('sha256')
    .update(`${key.repo}\0${key.pr}\0${key.headSha}${suffix}`)
    .digest('hex');
}

export interface ReviewQueueOptions {
  connection: ConnectionOptions;
  prefix?: string;
  attempts?: number;
  backoffMs?: number;
}

/**
 * Carries review runs to the workers (architecture: Scale, reliability and cost). `review_runs`
 * is the record of truth; asking again for a run already on the queue does nothing, and repairs
 * the queue if it lost the job.
 */
export class ReviewQueue {
  private readonly queue: Queue;
  private readonly attempts: number;
  private readonly backoffMs: number;

  constructor(options: ReviewQueueOptions) {
    this.attempts = options.attempts ?? DEFAULT_ATTEMPTS;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.queue = new Queue(REVIEW_QUEUE, {
      connection: options.connection,
      prefix: options.prefix ?? QUEUE_PREFIX,
    });
  }

  /** `rerun` is how many times the run was run again; 0 for its first time. */
  async enqueue(key: ReviewKey, rerun = 0): Promise<void> {
    const valid = reviewKeySchema.parse(key);
    await this.queue.add(REVIEW_JOB, valid, {
      jobId: reviewJobId(valid, rerun),
      attempts: this.attempts,
      backoff: { type: 'exponential', delay: this.backoffMs, jitter: BACKOFF_JITTER },
      removeOnComplete: true,
      removeOnFail: { age: FAILED_JOB_KEEP_SECONDS, count: FAILED_JOB_KEEP_COUNT },
    });
  }

  /** The counts of the review queue, and how long the oldest waiting review has waited. */
  async stats(now = Date.now()): Promise<QueueStats> {
    return queueStats(this.queue, now);
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}
