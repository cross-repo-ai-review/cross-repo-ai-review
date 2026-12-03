import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { queueStats } from '../../src/jobs/scan-queue.js';
import { connectRedis, dropPrefix, uniquePrefix } from '../helpers/redis.js';

describe('queue statistics', () => {
  let redis: Redis;
  let prefix: string;
  let queue: Queue;

  beforeAll(async () => {
    redis = await connectRedis();
  });
  afterAll(() => {
    redis.disconnect();
  });
  beforeEach(() => {
    prefix = uniquePrefix();
    queue = new Queue('scan', { connection: redis, prefix });
  });
  afterEach(async () => {
    await queue.close();
    await dropPrefix(redis, prefix);
  });

  it('is all zero, with no oldest, for an empty queue', async () => {
    expect(await queueStats(queue)).toEqual({
      waiting: 0,
      active: 0,
      delayed: 0,
      failed: 0,
      oldestWaitingMs: null,
    });
  });

  it('counts the jobs waiting, and how long the oldest has waited', async () => {
    const first = await queue.add('scan', { n: 1 });
    await queue.add('scan', { n: 2 });
    await queue.add('scan', { n: 3 });
    const stats = await queueStats(queue, first.timestamp + 90_000);
    expect(stats.waiting).toBe(3);
    // The oldest is the first, however the list is ordered.
    expect(stats.oldestWaitingMs).toBeGreaterThanOrEqual(90_000 - 1);
    expect(stats.oldestWaitingMs).toBeLessThan(120_000);
  });

  it('counts jobs that wait for a retry separately from the ones that wait to run', async () => {
    await queue.add('scan', { n: 1 });
    await queue.add('scan', { n: 2 }, { delay: 60_000 });
    const stats = await queueStats(queue);
    expect(stats).toMatchObject({ waiting: 1, delayed: 1 });
  });

  it('never reports a negative wait', async () => {
    const job = await queue.add('scan', { n: 1 });
    expect((await queueStats(queue, job.timestamp - 5_000)).oldestWaitingMs).toBe(0);
  });
});
