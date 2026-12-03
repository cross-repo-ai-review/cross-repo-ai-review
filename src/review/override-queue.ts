import { createHash } from 'node:crypto';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import type { Logger } from 'pino';
import { z } from 'zod';
import { QUEUE_PREFIX } from '../jobs/scan-queue.js';
import { scanShaSchema } from '../jobs/scan-jobs.js';
import { repoIdSchema } from '../lib/repo-id.js';

export const OVERRIDE_QUEUE = 'override';

const OVERRIDE_JOB = 'override';
const DEFAULT_ATTEMPTS = 5;
const DEFAULT_BACKOFF_MS = 5_000;
const BACKOFF_JITTER = 0.5;
const FAILED_JOB_KEEP_SECONDS = 7 * 24 * 3_600;
const FAILED_JOB_KEEP_COUNT = 1_000;

/**
 * The override label added to or removed from a pull request, as the signed delivery said it
 *. `login` and `senderType` are who did it. The webhook only passes them on: what
 * they may do is decided by the worker, which asks the host.
 */
export const overrideJobSchema = z.object({
  repo: repoIdSchema,
  pr: z.number().int().min(1),
  headSha: scanShaSchema,
  action: z.enum(['labeled', 'unlabeled']),
  label: z.string().min(1).max(100),
  login: z.string().min(1).max(100).optional(),
  senderType: z.string().min(1).max(40).optional(),
  /** `X-GitHub-Delivery`: a delivery GitHub sends again is the same job. */
  delivery: z.string().min(1).max(100).optional(),
});
export type OverrideJob = z.infer<typeof overrideJobSchema>;

/** One delivery is one job id, so a redelivery queues nothing new. */
export function overrideJobId(job: OverrideJob): string {
  return createHash('sha256')
    .update(
      [job.repo, job.pr, job.headSha, job.action, job.label, job.login ?? '', job.delivery ?? '']
        .map(String)
        .join('\0'),
    )
    .digest('hex');
}

export interface OverrideQueueOptions {
  connection: ConnectionOptions;
  prefix?: string;
  attempts?: number;
  backoffMs?: number;
}

/**
 * Carries the override label events to the worker, so the webhook answers at once and the lookup
 * of who may override (a call to the host) is done where it can be tried again.
 */
export class OverrideQueue {
  private readonly queue: Queue;
  private readonly attempts: number;
  private readonly backoffMs: number;

  constructor(options: OverrideQueueOptions) {
    this.attempts = options.attempts ?? DEFAULT_ATTEMPTS;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.queue = new Queue(OVERRIDE_QUEUE, {
      connection: options.connection,
      prefix: options.prefix ?? QUEUE_PREFIX,
    });
  }

  async enqueue(job: OverrideJob): Promise<void> {
    const valid = overrideJobSchema.parse(job);
    await this.queue.add(OVERRIDE_JOB, valid, {
      jobId: overrideJobId(valid),
      attempts: this.attempts,
      backoff: { type: 'exponential', delay: this.backoffMs, jitter: BACKOFF_JITTER },
      removeOnComplete: true,
      removeOnFail: { age: FAILED_JOB_KEEP_SECONDS, count: FAILED_JOB_KEEP_COUNT },
    });
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}

export interface OverrideWorkerOptions {
  connection: ConnectionOptions;
  prefix?: string;
  /** What to do with a job, and which try this is: the last try decides instead of throwing. */
  process: (job: OverrideJob, attempt: { made: number; max: number }) => Promise<unknown>;
  logger: Logger;
  concurrency?: number;
}

export function createOverrideWorker(options: OverrideWorkerOptions): Worker {
  const worker = new Worker(
    OVERRIDE_QUEUE,
    async (job) => {
      const parsed = overrideJobSchema.parse(job.data);
      return options.process(parsed, {
        made: job.attemptsMade,
        max: job.opts.attempts ?? 1,
      });
    },
    {
      connection: options.connection,
      prefix: options.prefix ?? QUEUE_PREFIX,
      concurrency: options.concurrency ?? 2,
    },
  );
  worker.on('failed', (job, error) => {
    options.logger.error({ job: job?.id, err: error }, 'an override label job failed');
  });
  worker.on('error', (error) => {
    options.logger.error({ err: error }, 'override worker error');
  });
  return worker;
}
