import { createHash } from 'node:crypto';
import { Queue, type ConnectionOptions } from 'bullmq';
import { ValidationError } from '../lib/errors.js';
import { scanKeySchema, type ScanJobDoc, type ScanJobs, type ScanKey } from './scan-jobs.js';

export const SCAN_QUEUE = 'scan';
/** Keeps our keys apart from any other BullMQ application sharing the Redis. */
export const QUEUE_PREFIX = 'crr';

const SCAN_JOB = 'scan';
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = 5_000;
const BACKOFF_JITTER = 0.5;
const DEAD_JOB_KEEP_SECONDS = 7 * 24 * 3_600;
const DEAD_JOB_KEEP_COUNT = 1_000;

export interface ScanQueueOptions {
  connection: ConnectionOptions;
  jobs: ScanJobs;
  prefix?: string;
  /** Tries per job, the first included. */
  attempts?: number;
  /** The first retry waits about this long; each next one doubles it, with jitter. */
  backoffMs?: number;
}

export interface QueueStats {
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  /** Milliseconds the oldest waiting job has waited; null when none waits. */
  oldestWaitingMs: number | null;
}

/** The counts of a BullMQ queue, and the age of the oldest job still waiting (looked for among the first 100). */
export async function queueStats(queue: Queue, now = Date.now()): Promise<QueueStats> {
  const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'prioritized');
  const waiting = (counts['waiting'] ?? 0) + (counts['prioritized'] ?? 0);
  const oldest =
    waiting === 0
      ? undefined
      : (await queue.getWaiting(0, 99)).reduce<number | undefined>(
          (min, job) => (min === undefined || job.timestamp < min ? job.timestamp : min),
          undefined,
        );
  return {
    waiting,
    active: counts['active'] ?? 0,
    delayed: counts['delayed'] ?? 0,
    failed: counts['failed'] ?? 0,
    oldestWaitingMs: oldest === undefined ? null : Math.max(0, now - oldest),
  };
}

export interface EnqueueResult {
  job: ScanJobDoc;
  /** False when the scan is running or already succeeded or died; nothing new was put on the queue. */
  accepted: boolean;
}

/**
 * The same scan always has the same id, so asking twice (a duplicate webhook, a polling pass
 * that overlaps one) never queues it twice. The id is a hash because BullMQ ids cannot hold the
 * separators a repo id and a sha would need.
 */
export function scanJobId(key: ScanKey): string {
  return createHash('sha256').update(`${key.repoId}\0${key.sha}\0${key.type}`).digest('hex');
}

/**
 * Puts scans on the queue (architecture: Scale, reliability and cost). `scan_jobs` is written
 * first and is the record of truth; the queue is only the transport. Asking again for a scan
 * that is still queued adds it to the queue again, which does nothing if it is there and repairs
 * it if the queue lost it.
 */
export class ScanQueue {
  private readonly queue: Queue;
  private readonly jobs: ScanJobs;
  private readonly attempts: number;
  private readonly backoffMs: number;

  constructor(options: ScanQueueOptions) {
    this.jobs = options.jobs;
    this.attempts = options.attempts ?? DEFAULT_ATTEMPTS;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.queue = new Queue(SCAN_QUEUE, {
      connection: options.connection,
      prefix: options.prefix ?? QUEUE_PREFIX,
    });
  }

  /**
   * Queues a scan of one commit. `force` runs a scan again that already succeeded or is dead
   * (an admin retry, or a rescan after an extractor upgrade).
   */
  async enqueue(key: ScanKey, options: { force?: boolean } = {}): Promise<EnqueueResult> {
    const parsed = scanKeySchema.safeParse(key);
    if (!parsed.success)
      throw new ValidationError(
        parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      );
    const valid = parsed.data;
    const { job, accepted } = await this.jobs.register(valid, { reset: options.force === true });
    if (!accepted) return { job, accepted };

    const id = scanJobId(valid);
    // A forced run replaces the finished or failed job the queue still holds under this id.
    if (options.force === true) await (await this.queue.getJob(id))?.remove();
    await this.queue.add(SCAN_JOB, valid, {
      jobId: id,
      attempts: this.attempts,
      backoff: { type: 'exponential', delay: this.backoffMs, jitter: BACKOFF_JITTER },
      removeOnComplete: true,
      // Failed jobs stay for a while so an admin can see and retry them.
      removeOnFail: { age: DEAD_JOB_KEEP_SECONDS, count: DEAD_JOB_KEEP_COUNT },
    });
    return { job, accepted };
  }

  /** How many scans are waiting, running or delayed for a retry. */
  async depth(): Promise<number> {
    const counts = await this.queue.getJobCounts('waiting', 'active', 'delayed', 'prioritized');
    return Object.values(counts).reduce((sum, n) => sum + n, 0);
  }

  /**
   * What an admin needs to know about the queue: how many scans wait, run, are delayed for a retry
   * or failed for good, and how long the oldest waiting one has waited.
   */
  async stats(now = Date.now()): Promise<QueueStats> {
    return queueStats(this.queue, now);
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}
