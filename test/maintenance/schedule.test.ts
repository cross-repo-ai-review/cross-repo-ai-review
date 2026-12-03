import { Writable } from 'node:stream';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createQueueConnection } from '../../src/jobs/redis.js';
import { createLogger } from '../../src/lib/logger.js';
import {
  MAINTENANCE_QUEUE,
  startMaintenance,
  type Maintenance,
} from '../../src/maintenance/schedule.js';
import { connectRedis, dropPrefix, REDIS_URL, uniquePrefix, waitFor } from '../helpers/redis.js';

const logger = createLogger('silent');
const HOUR = 3_600_000;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('scheduled change detection', () => {
  let redis: Redis;
  let prefix: string;
  let inspect: Queue;
  let polls: number;
  let reconciles: number;
  const running: Maintenance[] = [];

  const start = async (over: Partial<Parameters<typeof startMaintenance>[0]> = {}) => {
    const maintenance = await startMaintenance({
      connection: createQueueConnection(REDIS_URL, logger),
      logger,
      prefix,
      poll: () => {
        polls += 1;
        return Promise.resolve();
      },
      reconcile: () => {
        reconciles += 1;
        return Promise.resolve();
      },
      pollIntervalMs: HOUR,
      // Generous, so the short intervals below never see a tick skipped as late on a busy machine;
      // the tests of lateness say what they mean.
      maxLateMs: 60_000,
      reconcileCron: '0 3 * * *',
      ...over,
    });
    running.push(maintenance);
    return maintenance;
  };

  beforeAll(async () => {
    redis = await connectRedis();
  });
  afterAll(() => {
    redis.disconnect();
  });
  beforeEach(() => {
    prefix = uniquePrefix();
    polls = 0;
    reconciles = 0;
    inspect = new Queue(MAINTENANCE_QUEUE, {
      connection: createQueueConnection(REDIS_URL, logger),
      prefix,
    });
  });
  afterEach(async () => {
    await Promise.all(running.splice(0).map((m) => m.close()));
    await inspect.close();
    await dropPrefix(redis, prefix);
  });

  it('keeps one scheduler for the poll and one for the nightly sweep, with their settings', async () => {
    await start({ pollIntervalMs: 120_000, reconcileCron: '30 2 * * *' });
    const schedulers = await inspect.getJobSchedulers();
    const byId = Object.fromEntries(schedulers.map((s) => [s.key, s]));
    expect(Object.keys(byId).sort()).toEqual(['poll', 'reconcile']);
    expect(byId.poll).toMatchObject({ every: 120_000 });
    expect(byId.reconcile).toMatchObject({ pattern: '30 2 * * *', tz: 'UTC' });
  });

  it('moves the schedule while it runs: a new interval, the sweep off and on again, polling off', async () => {
    const maintenance = await start({ pollIntervalMs: 120_000, reconcileCron: '30 2 * * *' });
    const schedulers = async () =>
      Object.fromEntries((await inspect.getJobSchedulers()).map((s) => [s.key, s]));

    await maintenance.reschedule({ pollIntervalMs: 240_000, reconcileCron: '' });
    let byId = await schedulers();
    expect(Object.keys(byId)).toEqual(['poll']);
    expect(byId['poll']).toMatchObject({ every: 240_000 });

    await maintenance.reschedule({ pollIntervalMs: 0, reconcileCron: '15 4 * * *' });
    byId = await schedulers();
    expect(Object.keys(byId)).toEqual(['reconcile']);
    expect(byId['reconcile']).toMatchObject({ pattern: '15 4 * * *', tz: 'UTC' });

    await maintenance.reschedule({ pollIntervalMs: 60_000, reconcileCron: '15 4 * * *' });
    byId = await schedulers();
    expect(Object.keys(byId).sort()).toEqual(['poll', 'reconcile']);
    expect(byId['poll']).toMatchObject({ every: 60_000 });
  });

  describe('the gate timeout', () => {
    it('is scheduled every minute when given, next to the poll and the sweep', async () => {
      await start({ gateTimeouts: () => Promise.resolve() });
      const byId = Object.fromEntries((await inspect.getJobSchedulers()).map((s) => [s.key, s]));
      expect(Object.keys(byId).sort()).toEqual(['gate-timeout', 'poll', 'reconcile']);
      expect(byId['gate-timeout']).toMatchObject({ every: 60_000 });
    });

    it('is not scheduled when nothing is given', async () => {
      await start();
      const keys = (await inspect.getJobSchedulers()).map((s) => s.key);
      expect(keys).not.toContain('gate-timeout');
    });

    it('runs as soon as it starts, and survives a rescheduling of the poll', async () => {
      let ran = 0;
      const maintenance = await start({
        gateTimeouts: () => {
          ran += 1;
          return Promise.resolve();
        },
      });
      await waitFor(() => Promise.resolve(ran > 0 ? true : undefined), 'the first sweep');
      await maintenance.reschedule({ pollIntervalMs: 0, reconcileCron: '' });
      const keys = (await inspect.getJobSchedulers()).map((s) => s.key);
      expect(keys).toEqual(['gate-timeout']);
    });
  });

  it('runs a poll as soon as it starts', async () => {
    await start();
    await waitFor(() => Promise.resolve(polls > 0 ? true : undefined), 'the first poll');
    expect(reconciles).toBe(0);
  });

  it('polls again every interval', async () => {
    await start({ pollIntervalMs: 200 });
    await waitFor(() => Promise.resolve(polls >= 3 ? true : undefined), 'three polls');
  });

  it('runs one tick once, however many workers are up', async () => {
    await Promise.all([start(), start(), start()]);
    await waitFor(() => Promise.resolve(polls > 0 ? true : undefined), 'the first poll');
    await pause(600);
    expect(polls).toBe(1);
  });

  it('runs the nightly sweep when its job comes up', async () => {
    await start();
    await inspect.add('reconcile', {});
    await waitFor(() => Promise.resolve(reconciles > 0 ? true : undefined), 'the sweep');
    expect(reconciles).toBe(1);
  });

  it('turns polling and the sweep off with the settings, and removes a schedule that was set before', async () => {
    const first = await start({ pollIntervalMs: 120_000 });
    expect((await inspect.getJobSchedulers()).map((s) => s.key).sort()).toEqual([
      'poll',
      'reconcile',
    ]);
    await first.close();
    await start({ pollIntervalMs: 0, reconcileCron: '' });
    expect(await inspect.getJobSchedulers()).toEqual([]);
  });

  it('replaces a changed interval instead of adding a second schedule', async () => {
    const first = await start({ pollIntervalMs: 120_000 });
    await first.close();
    await start({ pollIntervalMs: 240_000 });
    const poll = (await inspect.getJobSchedulers()).filter((s) => s.key === 'poll');
    expect(poll).toHaveLength(1);
    expect(poll[0]).toMatchObject({ every: 240_000 });
  });

  it('skips a poll that comes up later than one interval, which the next tick makes redundant', async () => {
    await start({ pollIntervalMs: 60_000 });
    await waitFor(() => Promise.resolve(polls > 0 ? true : undefined), 'the on-time poll');
    const late = await inspect.add('poll', {}, { timestamp: Date.now() - 120_000 });
    await waitFor(async () => ((await late.isCompleted()) ? true : undefined), 'the late poll');
    expect((await inspect.getJob(late.id ?? ''))?.returnvalue).toEqual({ skipped: true });
    expect(polls).toBe(1);
  });

  it('judges lateness by the interval unless told otherwise', async () => {
    await start({ pollIntervalMs: 60_000, maxLateMs: undefined });
    await waitFor(() => Promise.resolve(polls > 0 ? true : undefined), 'the on-time poll');
    const within = await inspect.add('poll', {}, { timestamp: Date.now() - 30_000 });
    await waitFor(async () => ((await within.isCompleted()) ? true : undefined), 'the poll');
    expect((await inspect.getJob(within.id ?? ''))?.returnvalue).not.toEqual({ skipped: true });
    expect(polls).toBe(2);
    const late = await inspect.add('poll', {}, { timestamp: Date.now() - 90_000 });
    await waitFor(async () => ((await late.isCompleted()) ? true : undefined), 'the late poll');
    expect((await inspect.getJob(late.id ?? ''))?.returnvalue).toEqual({ skipped: true });
    expect(polls).toBe(2);
  });

  it('runs a poll that is later than one interval when allowed to', async () => {
    await start({ pollIntervalMs: 60_000, maxLateMs: 300_000 });
    await waitFor(() => Promise.resolve(polls > 0 ? true : undefined), 'the on-time poll');
    const late = await inspect.add('poll', {}, { timestamp: Date.now() - 120_000 });
    await waitFor(async () => ((await late.isCompleted()) ? true : undefined), 'the late poll');
    expect((await inspect.getJob(late.id ?? ''))?.returnvalue).not.toEqual({ skipped: true });
    expect(polls).toBe(2);
  });

  it('keeps ticking after a poll fails', async () => {
    let calls = 0;
    await start({
      pollIntervalMs: 200,
      poll: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error('git host down')) : Promise.resolve();
      },
    });
    await waitFor(() => Promise.resolve(calls >= 3 ? true : undefined), 'ticks after a failure');
  });

  it('stops when closed: a job that comes up afterwards is not run', async () => {
    const maintenance = await start({ pollIntervalMs: 200 });
    await waitFor(() => Promise.resolve(polls >= 2 ? true : undefined), 'two polls');
    await maintenance.close();
    const after = polls;
    const reconcilesBefore = reconciles;
    const job = await inspect.add('reconcile', {});
    await pause(700);
    expect(await job.isCompleted()).toBe(false);
    expect(reconciles).toBe(reconcilesBefore);
    expect(polls).toBe(after);
  });

  it('logs a tick that fails, with the job and the cause', async () => {
    const lines: string[] = [];
    const logged = createLogger(
      'error',
      new Writable({
        write(chunk: Buffer, _enc, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
    );
    await start({
      logger: logged,
      pollIntervalMs: 200,
      poll: () => Promise.reject(new Error('git host down')),
    });
    await waitFor(
      () =>
        Promise.resolve(lines.some((l) => l.includes('maintenance job failed')) ? true : undefined),
      'the failure to be logged',
    );
    const line = JSON.parse(lines.find((l) => l.includes('maintenance job failed')) ?? '{}') as {
      job?: string;
      err?: { message?: string };
    };
    expect(line.job).toBe('poll');
    expect(line.err?.message).toBe('git host down');
  });
});
