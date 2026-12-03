import { describe, expect, it } from 'vitest';
import type { QueueStats } from '../../src/jobs/scan-queue.js';
import type { WorkerBeat } from '../../src/system/heartbeat.js';
import {
  createSystemStatus,
  SLOW_QUEUE_MS,
  spanOf,
  type Component,
  type ComponentId,
  type StatusSources,
} from '../../src/system/status.js';

const NOW = new Date('2026-11-11T12:00:00.000Z');
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000).toISOString();
const calm: QueueStats = { waiting: 0, active: 0, delayed: 0, failed: 0, oldestWaitingMs: null };
const beat = (over: Partial<WorkerBeat> = {}): WorkerBeat => ({
  id: 'mac:101',
  startedAt: minutesAgo(120),
  beatAt: minutesAgo(0),
  scanConcurrency: 2,
  reviewConcurrency: 2,
  pollIntervalMs: 300_000,
  lastPoll: { at: minutesAgo(2), checked: 4, queued: 1, failed: 0 },
  ...over,
});

/** Everything healthy, one worker, nothing waiting, everything set up. */
const healthy = (over: Partial<StatusSources> = {}): StatusSources => ({
  version: '0.26.0',
  startedAt: new Date(NOW.getTime() - 3 * 3_600_000),
  readiness: () =>
    Promise.resolve({
      status: 'ready',
      checks: [
        { name: 'mongodb', status: 'up' },
        { name: 'redis', status: 'up' },
      ],
    }),
  workers: () => Promise.resolve([beat()]),
  queues: () => Promise.resolve({ scan: calm, review: calm }),
  pollIntervalMs: 300_000,
  secretsKeySet: true,
  adminTokenSet: false,
  githubApp: () => Promise.resolve({ appId: 4242 }),
  email: () => Promise.resolve({ host: 'smtp.example.com' }),
  providers: () => Promise.resolve({ enabled: 1, reasoning: 'local-ollama' }),
  now: () => NOW,
  ...over,
});

const run = async (over: Partial<StatusSources> = {}) => createSystemStatus(healthy(over))();
const part = (status: { components: Component[] }, id: ComponentId): Component => {
  const found = status.components.find((c) => c.id === id);
  if (found === undefined) throw new Error(`no ${id}`);
  return found;
};

describe('the system status', () => {
  describe('the settings that wait for a restart', () => {
    const waiting = (key: string, label: string, running: unknown, wanted: unknown) => ({
      key,
      label,
      running,
      wanted,
    });

    it('says every setting is applied when nothing waits, and an older worker without the field does not count', async () => {
      const status = await run({ restart: () => [], workers: () => Promise.resolve([beat()]) });
      expect(part(status, 'settings')).toMatchObject({
        status: 'up',
        summary: 'Every setting is applied',
        details: [],
      });
      expect(status.overall).toBe('ok');
    });

    it('names the setting, what the hub runs with and what the settings say, and asks for a restart', async () => {
      const status = await run({
        restart: () => [
          waiting(
            'git.allowedHosts',
            'Allowed Git Hosts',
            ['github.com'],
            ['git.example.com', 'github.com'],
          ),
        ],
      });
      expect(part(status, 'settings')).toMatchObject({
        status: 'degraded',
        summary: 'A restart is needed to apply 1 setting',
      });
      expect(part(status, 'settings').details).toEqual([
        'The hub runs with Allowed Git Hosts github.com, the settings say git.example.com, github.com.',
        'Restart what is listed to apply them. The rest of the settings already apply at once.',
      ]);
      expect(status.overall).toBe('degraded');
    });

    it('lists a worker that still runs the old value, by its name, next to the hub', async () => {
      const status = await run({
        restart: () => [waiting('rateLimit.windowMs', 'Request Limit Window', 60_000, 30_000)],
        workers: () =>
          Promise.resolve([
            beat({
              pendingRestart: [
                waiting('rateLimit.windowMs', 'Request Limit Window', 60_000, 30_000),
              ],
            }),
            beat({ id: 'mac:202' }),
          ]),
      });
      expect(part(status, 'settings').summary).toBe('A restart is needed to apply 1 setting');
      expect(part(status, 'settings').details.slice(0, 2)).toEqual([
        'The hub runs with Request Limit Window 60000, the settings say 30000.',
        'Worker mac:101 runs with Request Limit Window 60000, the settings say 30000.',
      ]);
      // The worker that already runs the new value is not listed.
      expect(part(status, 'settings').details.join(' ')).not.toContain('mac:202');
    });

    it('counts a setting once however many processes wait, and reads an empty text as empty', async () => {
      const status = await run({
        restart: () => [waiting('git.allowedHosts', 'Allowed Git Hosts', ['a.com'], ['b.com'])],
        workers: () =>
          Promise.resolve([
            beat({
              pendingRestart: [
                waiting('git.allowedHosts', 'Allowed Git Hosts', ['a.com'], ['b.com']),
              ],
            }),
            beat({
              id: 'mac:202',
              pendingRestart: [
                waiting('git.allowedHosts', 'Allowed Git Hosts', ['a.com'], ['b.com']),
                waiting(
                  'github.apiUrl',
                  'GitHub API Address',
                  '',
                  'https://ghe.example.com/api/v3',
                ),
              ],
            }),
          ]),
      });
      expect(part(status, 'settings').summary).toBe('A restart is needed to apply 2 settings');
      expect(part(status, 'settings').details).toContain(
        'Worker mac:202 runs with GitHub API Address empty, the settings say https://ghe.example.com/api/v3.',
      );
    });

    it('lists at most 20 lines and says how many more there are', async () => {
      const many = Array.from({ length: 25 }, (_, i) =>
        waiting(`k${String(i)}`, `Setting ${String(i)}`, 1, 2),
      );
      const status = await run({ restart: () => many });
      const details = part(status, 'settings').details;
      expect(details).toHaveLength(22);
      expect(details[20]).toBe('And 5 more.');
    });

    it('does not hide the other parts, and a worker list that cannot be read adds no lines', async () => {
      const status = await run({
        restart: () => [waiting('git.allowedHosts', 'Allowed Git Hosts', ['a.com'], ['b.com'])],
        workers: () => Promise.reject(new Error('redis is away')),
      });
      expect(part(status, 'worker').status).toBe('down');
      expect(part(status, 'settings').details[0]).toBe(
        'The hub runs with Allowed Git Hosts a.com, the settings say b.com.',
      );
      expect(status.overall).toBe('down');
    });

    it('judges change detection by the interval it has now, not the one it started with', async () => {
      let interval = 300_000;
      const sources = healthy({
        pollIntervalMs: () => interval,
        workers: () =>
          Promise.resolve([
            beat({ lastPoll: { at: minutesAgo(20), checked: 4, queued: 0, failed: 0 } }),
          ]),
      });
      const check = createSystemStatus(sources);
      expect(part(await check(), 'change-detection').status).not.toBe('up');
      // Polling every hour: a poll 20 minutes ago is on time.
      interval = 3_600_000;
      expect(part(await check(), 'change-detection').status).toBe('up');
    });
  });

  describe('when everything works', () => {
    it('lists every part, in order, and says ok', async () => {
      const status = await run();
      expect(status.checkedAt).toBe(NOW.toISOString());
      expect(status.overall).toBe('ok');
      expect(status.components.map((c) => c.id)).toEqual([
        'api',
        'mongodb',
        'redis',
        'worker',
        'queue',
        'change-detection',
        'secrets-key',
        'admin-token',
        'github-app',
        'email',
        'providers',
        'settings',
      ]);
      // The admin token is off unless someone set it, which is the quiet state.
      expect(
        status.components.every((c) => c.status === (c.id === 'admin-token' ? 'off' : 'up')),
      ).toBe(true);
    });

    it('says what is behind each part in plain words', async () => {
      const status = await run();
      expect(part(status, 'api').details).toEqual(['Version 0.26.0', 'Up for 3 hours']);
      expect(part(status, 'worker')).toMatchObject({
        summary: '1 worker is running',
        details: ['mac:101: up for 2 hours, 2 scan slots and 2 review slots'],
      });
      expect(part(status, 'queue').summary).toBe('Nothing is waiting');
      expect(part(status, 'change-detection').summary).toBe(
        'Polls every 5 minutes, the last one finished 2 minutes ago',
      );
      expect(part(status, 'email').summary).toBe('Sends through smtp.example.com');
      expect(part(status, 'github-app').summary).toBe('App 4242 is saved');
      expect(part(status, 'providers').summary).toBe(
        '1 provider is enabled, Reasoning is served by local-ollama',
      );
    });

    it('counts several workers', async () => {
      const status = await run({
        workers: () => Promise.resolve([beat(), beat({ id: 'mac:202' })]),
      });
      expect(part(status, 'worker').summary).toBe('2 workers are running');
      expect(part(status, 'worker').details).toHaveLength(2);
    });
  });

  describe('when no worker is running', () => {
    it('says so, says what happens, and the whole system is down', async () => {
      const status = await run({ workers: () => Promise.resolve([]) });
      expect(part(status, 'worker')).toMatchObject({
        status: 'down',
        summary: 'No worker is running',
      });
      expect(part(status, 'worker').details.join(' ')).toContain('stay queued');
      expect(status.overall).toBe('down');
    });

    it('says the queue is stuck, with how long the oldest job has waited', async () => {
      const status = await run({
        workers: () => Promise.resolve([]),
        queues: () =>
          Promise.resolve({
            scan: { ...calm, waiting: 4, oldestWaitingMs: 90 * 60_000 },
            review: calm,
          }),
      });
      expect(part(status, 'queue')).toMatchObject({
        status: 'down',
        summary: '4 jobs are waiting and no worker is running',
      });
      expect(part(status, 'queue').details).toContain('The oldest has waited 2 hours.');
    });

    it('says polling is not happening', async () => {
      const status = await run({ workers: () => Promise.resolve([]) });
      expect(part(status, 'change-detection')).toMatchObject({
        status: 'down',
        summary: 'Not polling, no worker is running',
      });
    });

    it('does not call an empty queue down, only the missing worker', async () => {
      const status = await run({ workers: () => Promise.resolve([]) });
      expect(part(status, 'queue').status).toBe('up');
    });
  });

  describe('the queue with a worker running', () => {
    const waitingFor = (ms: number) => () =>
      Promise.resolve({
        scan: { ...calm, waiting: 3, active: 2, oldestWaitingMs: ms },
        review: calm,
      });

    it('is up while jobs wait for a free slot for a short time', async () => {
      const status = await run({ queues: waitingFor(60_000) });
      expect(part(status, 'queue')).toMatchObject({
        status: 'up',
        summary: '3 jobs are waiting for a free slot',
      });
      expect(part(status, 'queue').details[0]).toBe(
        'Scans: 3 waiting, 2 running, 0 waiting to retry, 0 failed',
      );
    });

    it('is degraded when the oldest has waited past the limit, and says the worker may be stuck', async () => {
      const status = await run({ queues: waitingFor(SLOW_QUEUE_MS + 60_000) });
      expect(part(status, 'queue')).toMatchObject({
        status: 'degraded',
        summary: '3 jobs are waiting, the oldest for 11 minutes',
      });
      expect(part(status, 'queue').details.at(-1)).toContain('busy, stuck or too slow');
      expect(status.overall).toBe('degraded');
    });

    it('counts reviews as well as scans', async () => {
      const status = await run({
        queues: () =>
          Promise.resolve({ scan: calm, review: { ...calm, waiting: 2, oldestWaitingMs: 1_000 } }),
      });
      expect(part(status, 'queue').summary).toBe('2 jobs are waiting for a free slot');
      expect(part(status, 'queue').details[1]).toBe(
        'Reviews: 2 waiting, 0 running, 0 waiting to retry, 0 failed',
      );
    });

    it('says "1 job is"', async () => {
      const status = await run({
        queues: () =>
          Promise.resolve({ scan: { ...calm, waiting: 1, oldestWaitingMs: 1_000 }, review: calm }),
      });
      expect(part(status, 'queue').summary).toBe('1 job is waiting for a free slot');
    });
  });

  describe('change detection', () => {
    it('is off when polling is switched off, which is not a failure', async () => {
      const status = await run({ pollIntervalMs: 0 });
      expect(part(status, 'change-detection')).toMatchObject({
        status: 'off',
        summary: 'Polling is switched off',
      });
      expect(status.overall).toBe('ok');
    });

    it('is up with no poll finished yet', async () => {
      const status = await run({ workers: () => Promise.resolve([beat({ lastPoll: null })]) });
      expect(part(status, 'change-detection')).toMatchObject({
        status: 'up',
        summary: 'Polls every 5 minutes, no poll has finished yet',
      });
    });

    it('is degraded when the last poll is much older than the interval, and says how old', async () => {
      const status = await run({
        workers: () =>
          Promise.resolve([
            beat({ lastPoll: { at: minutesAgo(30), checked: 4, queued: 0, failed: 0 } }),
          ]),
      });
      expect(part(status, 'change-detection')).toMatchObject({
        status: 'degraded',
        summary: 'Last poll finished 30 minutes ago, it should come every 5 minutes',
      });
    });

    it('uses the newest poll of any worker, and reports what it found', async () => {
      const status = await run({
        workers: () =>
          Promise.resolve([
            beat({ lastPoll: { at: minutesAgo(40), checked: 1, queued: 0, failed: 0 } }),
            beat({
              id: 'mac:202',
              lastPoll: { at: minutesAgo(1), checked: 4, queued: 2, failed: 1 },
            }),
          ]),
      });
      expect(part(status, 'change-detection').status).toBe('up');
      expect(part(status, 'change-detection').details).toEqual([
        'Checked 4 repos, queued 2 scans, 1 repo could not be checked',
      ]);
    });
  });

  describe('MongoDB and Redis', () => {
    it('reports MongoDB down, and the whole system down', async () => {
      const status = await run({
        readiness: () =>
          Promise.resolve({
            status: 'not_ready',
            checks: [
              { name: 'mongodb', status: 'down' },
              { name: 'redis', status: 'up' },
            ],
          }),
      });
      expect(part(status, 'mongodb')).toMatchObject({ status: 'down', summary: 'Does not answer' });
      expect(part(status, 'redis').status).toBe('up');
      expect(status.overall).toBe('down');
    });

    it('says the worker and the queue cannot be told when Redis is down, instead of failing', async () => {
      const status = await run({
        readiness: () =>
          Promise.resolve({
            status: 'not_ready',
            checks: [
              { name: 'mongodb', status: 'up' },
              { name: 'redis', status: 'down' },
            ],
          }),
        workers: () => Promise.reject(new Error('connection is closed')),
        queues: () => Promise.reject(new Error('timed out')),
      });
      expect(part(status, 'redis')).toMatchObject({ status: 'down' });
      expect(part(status, 'worker')).toMatchObject({
        status: 'down',
        summary: 'Cannot tell, Redis does not answer',
      });
      expect(part(status, 'queue')).toMatchObject({
        status: 'down',
        summary: 'Cannot be read, Redis does not answer',
      });
    });

    it('reports both down when the probes themselves cannot run', async () => {
      const status = await run({ readiness: () => Promise.reject(new Error('boom')) });
      expect(part(status, 'mongodb').status).toBe('down');
      expect(part(status, 'redis').status).toBe('down');
    });
  });

  describe('the static admin token', () => {
    it('is off when it is not set, and does not make the system look worse', async () => {
      const status = await run();
      expect(part(status, 'admin-token')).toMatchObject({ status: 'off', summary: 'Not set' });
      expect(status.overall).toBe('ok');
    });

    it('is shown as in use when it is set, with what that means, and still says ok', async () => {
      const status = await run({ adminTokenSet: true });
      const token = part(status, 'admin-token');
      expect(token).toMatchObject({ status: 'up', summary: 'Set, and acts as an admin' });
      expect(token.details.join(' ')).toContain('never expires');
      expect(status.overall).toBe('ok');
    });
  });

  describe('what was never set up', () => {
    it('says so without calling the system down', async () => {
      const status = await run({
        secretsKeySet: false,
        githubApp: () => Promise.resolve(undefined),
        email: () => Promise.resolve(undefined),
        providers: () => Promise.resolve({ enabled: 0, reasoning: null }),
      });
      expect(part(status, 'secrets-key')).toMatchObject({
        status: 'not-configured',
        summary: 'Not set',
      });
      expect(part(status, 'github-app')).toMatchObject({
        status: 'not-configured',
        summary: 'Not connected',
      });
      expect(part(status, 'email')).toMatchObject({
        status: 'not-configured',
        summary: 'Not set up',
      });
      expect(part(status, 'providers')).toMatchObject({
        status: 'not-configured',
        summary: 'No provider is enabled',
      });
      expect(status.overall).toBe('ok');
    });

    it('is degraded when providers are enabled but the Reasoning role is not set', async () => {
      const status = await run({
        providers: () => Promise.resolve({ enabled: 2, reasoning: null }),
      });
      expect(part(status, 'providers')).toMatchObject({
        status: 'degraded',
        summary: '2 providers are enabled, the Reasoning role is not set',
      });
      expect(status.overall).toBe('degraded');
    });

    it('says "cannot be read" when a setting cannot be read, and is degraded, not down', async () => {
      const status = await run({ email: () => Promise.reject(new Error('mongo')) });
      expect(part(status, 'email')).toMatchObject({ status: 'down', summary: 'Cannot be read' });
      expect(status.overall).toBe('degraded');
    });
  });

  describe('secrets', () => {
    it('says nothing secret in any part', async () => {
      const status = await run();
      const text = JSON.stringify(status);
      expect(text).not.toMatch(/password|secret-|sk-|BEGIN/i);
    });
  });
});

describe('spanOf', () => {
  it.each([
    [1_000, '1 second'],
    [45_000, '45 seconds'],
    [60_000, '1 minute'],
    [5 * 60_000, '5 minutes'],
    [3_600_000, '1 hour'],
    [5 * 3_600_000, '5 hours'],
    [72 * 3_600_000, '3 days'],
  ])('writes %i ms as %s', (ms, text) => {
    expect(spanOf(ms)).toBe(text);
  });
});
