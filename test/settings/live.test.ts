import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import { loadConfig } from '../../src/config/env.js';
import { applySettings } from '../../src/settings/apply.js';
import { createLiveConfig, LIVE_REFRESH_MS, type LiveConfig } from '../../src/settings/live.js';
import { SETTINGS } from '../../src/settings/registry.js';
import type { PlatformSettingsStore } from '../../src/settings/store.js';

const base = loadConfig({
  MONGODB_URI: 'mongodb://localhost:27017/crr?directConnection=true',
  REDIS_URL: 'redis://localhost:6379',
  SCAN_JOB_TIMEOUT_MS: '300000',
});

/** A store whose custom values a test changes, or makes fail. */
function fakeStore(initial: Record<string, unknown> = {}) {
  const state = { values: initial, fail: false, reads: 0 };
  const store = {
    get: () => {
      state.reads += 1;
      return state.fail
        ? Promise.reject(new Error('mongo is away'))
        : Promise.resolve({ values: state.values });
    },
  } as unknown as PlatformSettingsStore;
  return { store, state };
}

function fakeLogger() {
  const lines: { level: string; msg: string; obj: unknown }[] = [];
  const log = (level: string) => (obj: unknown, msg?: string) => {
    lines.push({ level, msg: msg ?? String(obj), obj });
  };
  const logger = {
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
  } as unknown as Logger;
  return { logger, lines };
}

describe('the live config', () => {
  let live: LiveConfig;
  const make = (
    stored: Record<string, unknown> = {},
    startupValues: Record<string, unknown> = stored,
  ) => {
    const { store, state } = fakeStore(stored);
    const { logger, lines } = fakeLogger();
    const startup = applySettings(base, startupValues).config;
    live = createLiveConfig({ base, startup, store, logger, intervalMs: 1_000_000 });
    return { state, lines };
  };
  afterEach(() => {
    live.close();
  });

  it('starts as the config the process started with', () => {
    make({ 'scan.concurrency': 6 });
    expect(live.current().scan.concurrency).toBe(6);
    expect(live.current().scan.jobTimeoutMs).toBe(300_000);
  });

  it('applies a merge gate setting at once, leaving the rest of the gate as it was', async () => {
    const { state } = make();
    state.values = { 'gate.mode': 'blocking', 'gate.failOn': ['breaks_now'] };
    await live.refresh();
    expect(live.current().review.gate).toEqual({
      ...base.review.gate,
      mode: 'blocking',
      failOn: ['breaks_now'],
    });
  });

  it('picks up a change to a setting that applies at once, and says which', async () => {
    const { state } = make();
    const heard: { keys: readonly string[]; timeout: number }[] = [];
    live.onChange((config, keys) => heard.push({ keys, timeout: config.scan.jobTimeoutMs }));
    state.values = { 'scan.jobTimeoutMs': 90_000 };
    await live.refresh();
    expect(live.current().scan.jobTimeoutMs).toBe(90_000);
    expect(heard).toEqual([{ keys: ['scan.jobTimeoutMs'], timeout: 90_000 }]);
  });

  it('tells one change for all that moved in one look', async () => {
    const { state } = make();
    const heard: (readonly string[])[] = [];
    live.onChange((_c, keys) => heard.push(keys));
    state.values = {
      'scan.concurrency': 5,
      'retention.brainVersions': 40,
      'review.baseWaitMs': 10_000,
    };
    await live.refresh();
    expect(heard).toHaveLength(1);
    expect([...(heard[0] ?? [])].sort()).toEqual([
      'retention.brainVersions',
      'review.baseWaitMs',
      'scan.concurrency',
    ]);
  });

  it('says nothing when nothing changed, however often it looks', async () => {
    const { state } = make();
    const heard: unknown[] = [];
    live.onChange((_c, keys) => heard.push(keys));
    await live.refresh();
    state.values = { 'scan.concurrency': 5 };
    await live.refresh();
    await live.refresh();
    expect(heard).toHaveLength(1);
  });

  it('puts a setting back to the deployment value when its custom value is removed', async () => {
    const { state } = make({ 'scan.jobTimeoutMs': 90_000 });
    expect(live.current().scan.jobTimeoutMs).toBe(90_000);
    state.values = {};
    await live.refresh();
    expect(live.current().scan.jobTimeoutMs).toBe(300_000);
  });

  it('leaves alone a setting that applies after a restart, whatever is stored', async () => {
    const { state } = make();
    const heard: unknown[] = [];
    live.onChange((_c, keys) => heard.push(keys));
    state.values = {
      'git.allowedHosts': ['git.example.com'],
      'rateLimit.windowMs': 5_000,
      'github.apiUrl': 'https://ghe.example.com/api/v3',
    };
    await live.refresh();
    expect(live.current().allowedGitHosts).toEqual(['github.com']);
    expect(live.current().rateLimit.windowMs).toBe(base.rateLimit.windowMs);
    expect(live.current().github.apiUrl).toBe('https://api.github.com');
    expect(heard).toEqual([]);
  });

  it('keeps the value a restart setting started with even when a live one changes next to it', async () => {
    const { state } = make({ 'git.allowedHosts': ['git.example.com'] });
    state.values = { 'git.allowedHosts': ['other.example.com'], 'scan.concurrency': 4 };
    await live.refresh();
    expect(live.current().allowedGitHosts).toEqual(['git.example.com']);
    expect(live.current().scan.concurrency).toBe(4);
  });

  it('ignores a stored value outside its limits, and says so once, not every look', async () => {
    const { state, lines } = make();
    state.values = { 'scan.concurrency': 9_999, 'review.concurrency': 3 };
    await live.refresh();
    await live.refresh();
    await live.refresh();
    expect(live.current().scan.concurrency).toBe(2);
    expect(live.current().review.concurrency).toBe(3);
    expect(
      lines.filter((l) => l.level === 'warn' && l.msg === 'a custom setting was ignored'),
    ).toHaveLength(1);
  });

  it('keeps the last values when the database cannot be read, says so once, and carries on when it can', async () => {
    const { state, lines } = make({ 'scan.concurrency': 6 });
    state.fail = true;
    await live.refresh();
    await live.refresh();
    expect(live.current().scan.concurrency).toBe(6);
    expect(lines.filter((l) => l.level === 'warn')).toHaveLength(1);
    state.fail = false;
    state.values = { 'scan.concurrency': 7 };
    await live.refresh();
    expect(live.current().scan.concurrency).toBe(7);
  });

  it('lets a listener stop listening, and does not let one that fails stop the others', async () => {
    const { state, lines } = make();
    const heard: string[] = [];
    const stop = live.onChange(() => heard.push('first'));
    live.onChange(() => {
      throw new Error('boom');
    });
    live.onChange(() => heard.push('third'));
    state.values = { 'scan.concurrency': 3 };
    await live.refresh();
    expect(heard).toEqual(['first', 'third']);
    expect(lines.some((l) => l.level === 'error')).toBe(true);
    stop();
    state.values = { 'scan.concurrency': 4 };
    await live.refresh();
    expect(heard).toEqual(['first', 'third', 'third']);
  });

  describe('what a restart would change', () => {
    it('is nothing at the start, and nothing for a setting that applies at once', async () => {
      const { state } = make();
      expect(live.pending()).toEqual([]);
      state.values = { 'scan.concurrency': 5 };
      await live.refresh();
      expect(live.pending()).toEqual([]);
    });

    it('lists a setting that waits for a restart once the stored value differs, with the label, what runs and what is wanted', async () => {
      const { state } = make();
      state.values = { 'git.allowedHosts': ['git.example.com'], 'rateLimit.windowMs': 5_000 };
      await live.refresh();
      expect([...live.pending()].sort((a, b) => a.key.localeCompare(b.key))).toEqual([
        {
          key: 'git.allowedHosts',
          label: 'Allowed Git Hosts',
          running: ['github.com'],
          wanted: ['git.example.com'],
        },
        {
          key: 'rateLimit.windowMs',
          label: 'Request Limit Window',
          running: 60_000,
          wanted: 5_000,
        },
      ]);
    });

    it('does not call it a change to a listener, there is nothing to apply', async () => {
      const { state } = make();
      const heard: unknown[] = [];
      live.onChange((_c, keys) => heard.push(keys));
      state.values = { 'git.allowedHosts': ['git.example.com'] };
      await live.refresh();
      expect(heard).toEqual([]);
      expect(live.pending()).toHaveLength(1);
    });

    it('clears when the stored value goes back to what runs, and when the process started with the new one', async () => {
      const { state } = make();
      state.values = { 'git.allowedHosts': ['git.example.com'] };
      await live.refresh();
      expect(live.pending()).toHaveLength(1);
      state.values = {};
      await live.refresh();
      expect(live.pending()).toEqual([]);
      // A process that started after the change runs the new value: nothing waits.
      live.close();
      const { state: again } = make({ 'git.allowedHosts': ['git.example.com'] });
      again.values = { 'git.allowedHosts': ['git.example.com'] };
      await live.refresh();
      expect(live.pending()).toEqual([]);
    });

    it('does not count a value that is outside its limits, which the process ignores', async () => {
      const { state } = make();
      state.values = { 'rateLimit.windowMs': -5 };
      await live.refresh();
      expect(live.pending()).toEqual([]);
    });

    it('keeps the last list when the database cannot be read', async () => {
      const { state } = make();
      state.values = { 'git.allowedHosts': ['git.example.com'] };
      await live.refresh();
      state.fail = true;
      await live.refresh();
      expect(live.pending()).toHaveLength(1);
    });
  });

  describe('on its own', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('looks every few seconds by itself, and stops when closed', async () => {
      const { store, state } = fakeStore();
      const { logger } = fakeLogger();
      live = createLiveConfig({ base, startup: base, store, logger });
      expect(LIVE_REFRESH_MS).toBe(5_000);
      state.values = { 'scan.concurrency': 8 };
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS + 10);
      expect(live.current().scan.concurrency).toBe(8);
      const reads = state.reads;
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 2);
      expect(state.reads).toBe(reads + 2);
      live.close();
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 3);
      expect(state.reads).toBe(reads + 2);
    });
  });
});

describe('which settings apply at once', () => {
  it('are exactly these, so moving one is a decision and not an accident', () => {
    expect(
      SETTINGS.filter((s) => s.apply === 'live')
        .map((s) => s.key)
        .sort(),
    ).toEqual([
      'gate.atRisk',
      'gate.failOn',
      'gate.mode',
      'gate.onTimeout',
      'gate.overrideLabel',
      'gate.staleBrain',
      'gate.timeoutMinutes',
      'limits.allowedModels',
      'limits.blockedPaths',
      'limits.maxTokensPerRun',
      'rateLimit.max',
      'retention.brainVersions',
      'retention.deadScanJobsDays',
      'retention.deletedRepoDays',
      'retention.scanJobsDays',
      'review.baseWaitMs',
      'review.concurrency',
      'review.concurrencyPerRepo',
      'review.consumerReview',
      'review.inlineComments',
      'review.jobTimeoutMs',
      'review.recommendPrompts',
      'review.typeCheckExclude',
      'review.typeCheckMaxConsumers',
      'review.typeCheckTotalMs',
      'review.typeChecks',
      'scan.concurrency',
      'scan.extractMemoryMb',
      'scan.jobTimeoutMs',
      'session.idleMinutes',
      'session.maxHours',
      'sync.pollConcurrency',
      'sync.pollIntervalMs',
      'sync.reconcileCron',
      'sync.reconcileCycleDays',
    ]);
  });

  it('leaves after a restart what is fixed when a part is built (the request window) or is a security rule (the allowed hosts, the GitHub address)', () => {
    expect(
      SETTINGS.filter((s) => s.apply === 'restart')
        .map((s) => s.key)
        .sort(),
    ).toEqual(['git.allowedHosts', 'github.apiUrl', 'rateLimit.windowMs']);
  });
});
