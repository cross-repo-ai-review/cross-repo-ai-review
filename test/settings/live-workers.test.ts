import { describe, expect, it } from 'vitest';
import type { Logger } from 'pino';
import { loadConfig } from '../../src/config/env.js';
import { applySettings } from '../../src/settings/apply.js';
import { createLiveConfig } from '../../src/settings/live.js';
import { applyLiveSettings } from '../../src/settings/live-workers.js';
import type { PlatformSettingsStore } from '../../src/settings/store.js';

const base = loadConfig({
  MONGODB_URI: 'mongodb://localhost:27017/crr?directConnection=true',
  REDIS_URL: 'redis://localhost:6379',
});

function setup() {
  const state = { values: {} as Record<string, unknown> };
  const store = {
    get: () => Promise.resolve({ values: state.values }),
  } as unknown as PlatformSettingsStore;
  const logged: string[] = [];
  const logger = {
    info: (_o: unknown, msg: string) => logged.push(`info: ${msg}`),
    warn: () => undefined,
    error: (_o: unknown, msg: string) => logged.push(`error: ${msg}`),
  } as unknown as Logger;
  const live = createLiveConfig({
    base,
    startup: applySettings(base, {}).config,
    store,
    logger,
    intervalMs: 1_000_000,
  });
  const scanWorker = { concurrency: 2 };
  const reviewWorker = { concurrency: 2 };
  const schedules: { pollIntervalMs: number; reconcileCron: string }[] = [];
  let failReschedule = false;
  const stop = applyLiveSettings(live, {
    scanWorker,
    reviewWorker,
    reschedule: (next) => {
      schedules.push(next);
      return failReschedule ? Promise.reject(new Error('redis is away')) : Promise.resolve();
    },
    logger,
  });
  return {
    state,
    live,
    scanWorker,
    reviewWorker,
    schedules,
    logged,
    stop,
    failReschedule: () => {
      failReschedule = true;
    },
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('applying live settings to the running workers', () => {
  it('gives a running scan worker a new number of scans at once, and leaves the review worker alone', async () => {
    const t = setup();
    t.state.values = { 'scan.concurrency': 7 };
    await t.live.refresh();
    expect(t.scanWorker.concurrency).toBe(7);
    expect(t.reviewWorker.concurrency).toBe(2);
    t.live.close();
  });

  it('gives the review worker a new number of reviews at once', async () => {
    const t = setup();
    t.state.values = { 'review.concurrency': 5 };
    await t.live.refresh();
    expect(t.reviewWorker.concurrency).toBe(5);
    expect(t.scanWorker.concurrency).toBe(2);
    t.live.close();
  });

  it('moves the schedule of change detection with both values, when the interval or the nightly sweep changes', async () => {
    const t = setup();
    t.state.values = { 'sync.pollIntervalMs': 600_000 };
    await t.live.refresh();
    await tick();
    expect(t.schedules).toEqual([{ pollIntervalMs: 600_000, reconcileCron: '0 3 * * *' }]);
    t.state.values = { 'sync.pollIntervalMs': 600_000, 'sync.reconcileCron': '' };
    await t.live.refresh();
    await tick();
    expect(t.schedules.at(-1)).toEqual({ pollIntervalMs: 600_000, reconcileCron: '' });
    t.state.values = { 'sync.pollIntervalMs': 0, 'sync.reconcileCron': '' };
    await t.live.refresh();
    await tick();
    expect(t.schedules.at(-1)).toEqual({ pollIntervalMs: 0, reconcileCron: '' });
    t.live.close();
  });

  it('does nothing for a setting that is read where it is used', async () => {
    const t = setup();
    t.state.values = { 'scan.jobTimeoutMs': 60_000, 'retention.brainVersions': 10 };
    await t.live.refresh();
    await tick();
    expect(t.scanWorker.concurrency).toBe(2);
    expect(t.reviewWorker.concurrency).toBe(2);
    expect(t.schedules).toEqual([]);
    t.live.close();
  });

  it('says it when the schedule cannot be moved, and carries on with the next change', async () => {
    const t = setup();
    t.failReschedule();
    t.state.values = { 'sync.pollIntervalMs': 600_000 };
    await t.live.refresh();
    await tick();
    expect(t.logged).toContain('error: change detection could not be rescheduled');
    t.state.values = { 'sync.pollIntervalMs': 600_000, 'scan.concurrency': 4 };
    await t.live.refresh();
    expect(t.scanWorker.concurrency).toBe(4);
    t.live.close();
  });

  it('stops applying when told to', async () => {
    const t = setup();
    t.stop();
    t.state.values = { 'scan.concurrency': 9 };
    await t.live.refresh();
    expect(t.scanWorker.concurrency).toBe(2);
    t.live.close();
  });
});
