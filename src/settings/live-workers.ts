import type { Worker } from 'bullmq';
import type { Logger } from 'pino';
import type { LiveConfig } from './live.js';

export interface LiveTargets {
  scanWorker: Pick<Worker, 'concurrency'>;
  reviewWorker: Pick<Worker, 'concurrency'>;
  /** Moves the schedule of change detection to a new interval and nightly sweep. */
  reschedule: (next: { pollIntervalMs: number; reconcileCron: string }) => Promise<void>;
  logger: Logger;
}

/**
 * What cannot be read at the moment it is used has to be told when it changes: how many scans and
 * reviews a worker runs at once (BullMQ takes a new number while running), and when change
 * detection runs (the schedule lives in Redis). Everything else is read from `live.current()`
 * where it is used. Returns a function that stops listening.
 */
export function applyLiveSettings(live: LiveConfig, targets: LiveTargets): () => void {
  const { scanWorker, reviewWorker, reschedule, logger } = targets;
  return live.onChange((config, changed) => {
    if (changed.includes('scan.concurrency')) scanWorker.concurrency = config.scan.concurrency;
    if (changed.includes('review.concurrency'))
      reviewWorker.concurrency = config.review.concurrency;
    if (changed.includes('sync.pollIntervalMs') || changed.includes('sync.reconcileCron')) {
      reschedule({
        pollIntervalMs: config.sync.pollIntervalMs,
        reconcileCron: config.sync.reconcileCron,
      }).then(
        () => {
          logger.info(
            {
              pollIntervalMs: config.sync.pollIntervalMs,
              reconcileCron: config.sync.reconcileCron,
            },
            'change detection rescheduled',
          );
        },
        (err: unknown) => {
          logger.error({ err }, 'change detection could not be rescheduled');
        },
      );
    }
  });
}
