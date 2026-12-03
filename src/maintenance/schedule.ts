import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import type { Logger } from 'pino';
import { QUEUE_PREFIX } from '../jobs/scan-queue.js';

export const MAINTENANCE_QUEUE = 'maintenance';
const POLL = 'poll';
const RECONCILE = 'reconcile';
const GATE_TIMEOUT = 'gate-timeout';
/** How often waiting checks are looked at. The shortest wait a gate allows is a minute. */
export const GATE_TIMEOUT_EVERY_MS = 60_000;
const KEEP_DONE = 20;
const KEEP_FAILED = 50;

export interface MaintenanceOptions {
  connection: ConnectionOptions;
  logger: Logger;
  prefix?: string;
  /** Runs one poll; see `pollOnce`. */
  poll: () => Promise<unknown>;
  /** Runs the nightly sweep; see `reconcile`. */
  reconcile: () => Promise<unknown>;
  /**
   * Ends the checks of blocking reviews that waited too long for a verdict, once a minute (see
   * `endTimedOutChecks`). Without it nothing is scheduled.
   */
  gateTimeouts?: () => Promise<unknown>;
  /** 0 turns polling off. */
  pollIntervalMs: number;
  /**
   * How late a poll may come up before it is skipped. Defaults to one interval, because by then
   * the next tick is due and compares the same branches. Tests use a short interval and raise
   * this, since a loaded machine can be late by more than a short interval.
   */
  maxLateMs?: number;
  /** Five-field cron in UTC; empty turns the nightly sweep off. */
  reconcileCron: string;
}

export interface Maintenance {
  /** Moves the schedule: a new poll interval (0 turns polling off) and nightly sweep (empty turns it off). */
  reschedule(next: { pollIntervalMs: number; reconcileCron: string }): Promise<void>;
  close(): Promise<void>;
}

/**
 * Runs change detection on a schedule. The schedule lives in Redis as BullMQ job schedulers
 * (one id each, so any number of workers can start this and a tick is still created once and run
 * once). A poll that runs late, because the last one was slow or no worker was up, is skipped
 * rather than queued up behind its successors: the next tick compares the same branches anyway.
 */
export async function startMaintenance(options: MaintenanceOptions): Promise<Maintenance> {
  const { connection, logger } = options;
  // What the schedule is now, so a poll that comes up late is judged by the current interval.
  let schedule = { pollIntervalMs: options.pollIntervalMs, reconcileCron: options.reconcileCron };
  const maxLate = () => options.maxLateMs ?? schedule.pollIntervalMs;
  const prefix = options.prefix ?? QUEUE_PREFIX;
  const queue = new Queue(MAINTENANCE_QUEUE, { connection, prefix });
  const template = (name: string) => ({
    name,
    opts: {
      attempts: 1,
      removeOnComplete: { count: KEEP_DONE },
      removeOnFail: { count: KEEP_FAILED },
    },
  });

  // Upsert replaces a changed interval or cron in place; removal is how a setting turns a job off.
  const apply = async (next: typeof schedule): Promise<void> => {
    if (next.pollIntervalMs > 0)
      await queue.upsertJobScheduler(POLL, { every: next.pollIntervalMs }, template(POLL));
    else await queue.removeJobScheduler(POLL);
    if (next.reconcileCron !== '')
      await queue.upsertJobScheduler(
        RECONCILE,
        { pattern: next.reconcileCron, tz: 'UTC' },
        template(RECONCILE),
      );
    else await queue.removeJobScheduler(RECONCILE);
    if (options.gateTimeouts !== undefined)
      await queue.upsertJobScheduler(
        GATE_TIMEOUT,
        { every: GATE_TIMEOUT_EVERY_MS },
        template(GATE_TIMEOUT),
      );
    schedule = next;
  };
  await apply(schedule);

  const worker = new Worker(
    MAINTENANCE_QUEUE,
    async (job) => {
      if (job.name === POLL) {
        if (Date.now() - job.timestamp > maxLate()) {
          logger.warn({ lateMs: Date.now() - job.timestamp }, 'poll tick skipped, it ran late');
          return { skipped: true };
        }
        return options.poll();
      }
      if (job.name === RECONCILE) return options.reconcile();
      if (job.name === GATE_TIMEOUT) return options.gateTimeouts?.();
      throw new Error(`unknown maintenance job ${job.name}`);
    },
    // One at a time per worker: a poll and a sweep both talk to the git host and the index.
    { connection, prefix, concurrency: 1 },
  );
  worker.on('failed', (job, error) => {
    logger.error({ job: job?.name, err: error }, 'maintenance job failed');
  });
  worker.on('error', (error) => {
    logger.error({ err: error }, 'maintenance worker error');
  });

  return {
    reschedule: apply,
    async close() {
      await worker.close();
      await queue.close();
    },
  };
}
