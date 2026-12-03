import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/lib/logger.js';
import {
  readWorkers,
  startHeartbeat,
  type BeatInfo,
  type Heartbeat,
} from '../../src/system/heartbeat.js';
import { connectRedis, dropPrefix, uniquePrefix, waitFor } from '../helpers/redis.js';

const info: BeatInfo = {
  startedAt: '2026-11-11T10:00:00.000Z',
  scanConcurrency: 2,
  reviewConcurrency: 3,
  pollIntervalMs: 300_000,
  lastPoll: null,
};

describe('worker heartbeat', () => {
  let redis: Redis;
  let prefix: string;
  const started: Heartbeat[] = [];
  const start = (over: Partial<Parameters<typeof startHeartbeat>[0]> = {}) => {
    const beat = startHeartbeat({
      connection: redis,
      logger: createLogger('silent'),
      prefix,
      info: () => info,
      ...over,
    });
    started.push(beat);
    return beat;
  };

  beforeAll(async () => {
    redis = await connectRedis();
  });
  afterAll(() => {
    redis.disconnect();
  });
  beforeEach(() => {
    prefix = uniquePrefix();
  });
  afterEach(async () => {
    await Promise.all(started.splice(0).map((b) => b.close()));
    await dropPrefix(redis, prefix);
  });

  it('sees no worker before one starts', async () => {
    expect(await readWorkers(redis, prefix)).toEqual([]);
  });

  it('shows a worker at once, with what it told the hub and when', async () => {
    const beat = start({ id: 'mac:101', now: () => new Date('2026-11-11T12:00:00.000Z') });
    await waitFor(
      async () => ((await readWorkers(redis, prefix)).length === 1 ? true : undefined),
      'the worker to show',
    );
    expect(await readWorkers(redis, prefix)).toEqual([
      { ...info, id: 'mac:101', beatAt: '2026-11-11T12:00:00.000Z' },
    ]);
    expect(beat.id).toBe('mac:101');
  });

  it('names a worker after its host and process when it is not given a name', () => {
    const beat = start();
    expect(beat.id).toMatch(/:\d+$/);
  });

  it('sees every worker, oldest first', async () => {
    start({ id: 'b', info: () => ({ ...info, startedAt: '2026-11-11T11:00:00.000Z' }) });
    start({ id: 'a', info: () => ({ ...info, startedAt: '2026-11-11T09:00:00.000Z' }) });
    await waitFor(
      async () => ((await readWorkers(redis, prefix)).length === 2 ? true : undefined),
      'both workers to show',
    );
    expect((await readWorkers(redis, prefix)).map((w) => w.id)).toEqual(['a', 'b']);
  });

  it('keeps saying it is alive, with what changed in between', async () => {
    let polled: BeatInfo['lastPoll'] = null;
    start({ id: 'w', intervalMs: 50, info: () => ({ ...info, lastPoll: polled }) });
    await waitFor(
      async () => ((await readWorkers(redis, prefix)).length === 1 ? true : undefined),
      'the worker to show',
    );
    polled = { at: '2026-11-11T12:05:00.000Z', checked: 4, queued: 1, failed: 0 };
    await waitFor(
      async () => (await readWorkers(redis, prefix))[0]?.lastPoll ?? undefined,
      'the new poll to show',
    );
    expect((await readWorkers(redis, prefix))[0]?.lastPoll).toEqual(polled);
  });

  it('is gone when it stops saying so: the key expires, no clean shutdown needed', async () => {
    start({ id: 'crashed', intervalMs: 60_000, ttlMs: 150 });
    await waitFor(
      async () => ((await readWorkers(redis, prefix)).length === 1 ? true : undefined),
      'the worker to show',
    );
    await waitFor(
      async () => ((await readWorkers(redis, prefix)).length === 0 ? true : undefined),
      'the key to expire',
      3_000,
    );
    expect(await readWorkers(redis, prefix)).toEqual([]);
  });

  it('is gone at once on a clean shutdown', async () => {
    const beat = start({ id: 'tidy' });
    await waitFor(
      async () => ((await readWorkers(redis, prefix)).length === 1 ? true : undefined),
      'the worker to show',
    );
    await beat.close();
    expect(await readWorkers(redis, prefix)).toEqual([]);
  });

  it('does not see the workers of another prefix, nor anything that is not a heartbeat', async () => {
    start({ id: 'mine' });
    const other = uniquePrefix();
    await redis.set(
      `${other}:worker:theirs`,
      JSON.stringify({ ...info, id: 'theirs', beatAt: 'x' }),
    );
    await redis.set(`${prefix}:worker:broken`, 'not json');
    await redis.set(`${prefix}:worker:partial`, JSON.stringify({ hello: 1 }));
    await waitFor(
      async () => ((await readWorkers(redis, prefix)).length === 1 ? true : undefined),
      'the worker to show',
    );
    expect((await readWorkers(redis, prefix)).map((w) => w.id)).toEqual(['mine']);
    await dropPrefix(redis, other);
  });

  it('does not stop the worker when Redis cannot be written', async () => {
    const failing = {
      set: () => Promise.reject(new Error('closed')),
      del: () => Promise.resolve(0),
    } as unknown as Redis;
    const beat = startHeartbeat({
      connection: failing,
      logger: createLogger('silent'),
      prefix,
      info: () => info,
      intervalMs: 20,
    });
    await new Promise((r) => setTimeout(r, 80));
    await expect(beat.close()).resolves.toBeUndefined();
  });
});
