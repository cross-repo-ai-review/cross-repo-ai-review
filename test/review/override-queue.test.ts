import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createQueueConnection } from '../../src/jobs/redis.js';
import { createLogger } from '../../src/lib/logger.js';
import {
  createOverrideWorker,
  OverrideQueue,
  overrideJobId,
  type OverrideJob,
} from '../../src/review/override-queue.js';
import { connectRedis, dropPrefix, REDIS_URL, uniquePrefix, waitFor } from '../helpers/redis.js';

const logger = createLogger('silent');
const job = (over: Partial<OverrideJob> = {}): OverrideJob => ({
  repo: 'host',
  pr: 7,
  headSha: 'a'.repeat(40),
  action: 'labeled',
  label: 'cross-repo-ack',
  login: 'maria',
  senderType: 'User',
  delivery: 'd-1',
  ...over,
});

describe('the override label queue', () => {
  let redis: Redis;
  let prefix: string;
  let queue: OverrideQueue;
  let seen: { job: OverrideJob; made: number; max: number }[];
  const closers: (() => Promise<unknown>)[] = [];

  const start = (
    process: (j: OverrideJob, a: { made: number; max: number }) => Promise<unknown>,
  ) => {
    const worker = createOverrideWorker({
      connection: createQueueConnection(REDIS_URL, logger),
      prefix,
      logger,
      process: async (j, a) => {
        seen.push({ job: j, made: a.made, max: a.max });
        return process(j, a);
      },
    });
    closers.push(() => worker.close());
    return worker;
  };

  beforeAll(async () => {
    redis = await connectRedis();
  });
  afterAll(() => {
    redis.disconnect();
  });
  beforeEach(() => {
    prefix = uniquePrefix();
    seen = [];
    queue = new OverrideQueue({
      connection: createQueueConnection(REDIS_URL, logger),
      prefix,
      attempts: 3,
      backoffMs: 20,
    });
  });
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
    await queue.close();
    await dropPrefix(redis, prefix);
  });

  it('gives a worker the job as it was queued, with which try it is', async () => {
    start(() => Promise.resolve());
    await queue.enqueue(job());
    await waitFor(() => Promise.resolve(seen.length > 0 ? true : undefined), 'the job');
    expect(seen[0]).toEqual({ job: job(), made: 0, max: 3 });
  });

  it('tries again when the work throws, with the count going up to the last try', async () => {
    start((_j, a) => (a.made < 2 ? Promise.reject(new Error('host is down')) : Promise.resolve()));
    await queue.enqueue(job());
    await waitFor(() => Promise.resolve(seen.length >= 3 ? true : undefined), 'three tries');
    expect(seen.map((s) => s.made)).toEqual([0, 1, 2]);
    expect(seen.every((s) => s.max === 3)).toBe(true);
  });

  it('does not queue a delivery GitHub sends again, but does queue a different one', async () => {
    await queue.enqueue(job({ delivery: 'same' }));
    await queue.enqueue(job({ delivery: 'same' }));
    await queue.enqueue(job({ delivery: 'other' }));
    start(() => Promise.resolve());
    await waitFor(() => Promise.resolve(seen.length >= 2 ? true : undefined), 'two jobs');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(seen.map((s) => s.job.delivery).sort()).toEqual(['other', 'same']);
  });

  it('tells apart adding and removing the label, and different people, in one id', () => {
    const ids = new Set([
      overrideJobId(job()),
      overrideJobId(job({ action: 'unlabeled' })),
      overrideJobId(job({ login: 'visitor' })),
      overrideJobId(job({ headSha: 'b'.repeat(40) })),
      overrideJobId(job({ label: 'other' })),
    ]);
    expect(ids.size).toBe(5);
    expect(overrideJobId(job())).toBe(overrideJobId(job()));
  });

  it('refuses a job that does not fit before it reaches Redis', async () => {
    await expect(queue.enqueue(job({ label: '' }))).rejects.toThrow();
    await expect(queue.enqueue(job({ pr: 0 }))).rejects.toThrow();
    await expect(queue.enqueue(job({ headSha: 'not-a-sha' }))).rejects.toThrow();
    await expect(queue.enqueue(job({ login: 'x'.repeat(101) }))).rejects.toThrow();
  });
});
