import type { Redis } from 'ioredis';
import { QUEUE_PREFIX } from '../jobs/scan-queue.js';
import { Slots } from '../jobs/slots.js';

/**
 * How many reviews of one repo run at once, across every worker (architecture: PR review flow,
 * Several PRs at once, fair scheduling). The caps on a worker are global, so one repo's burst of
 * PRs would use every slot and starve the rest; this keeps each repo to its share. A review that
 * cannot get a slot is put back on the queue for a moment by the worker, never kept waiting in a
 * slot of its own, so reviews of other repos behind it are not held up.
 */
export class RepoSlots extends Slots {
  constructor(redis: Pick<Redis, 'eval' | 'zrem' | 'zcount'>, prefix: string = QUEUE_PREFIX) {
    super(redis, 'review-slots', prefix);
  }
}
