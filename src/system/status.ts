import { read, type Live } from '../lib/live-value.js';
import type { ReadinessReport } from '../services/readiness.js';
import type { QueueStats } from '../jobs/scan-queue.js';
import type { WorkerBeat } from './heartbeat.js';

export type ComponentStatus = 'up' | 'degraded' | 'down' | 'not-configured' | 'off';
export type ComponentId =
  | 'api'
  | 'mongodb'
  | 'redis'
  | 'worker'
  | 'queue'
  | 'change-detection'
  | 'secrets-key'
  | 'admin-token'
  | 'github-app'
  | 'email'
  | 'providers'
  | 'settings';

/** One moving part of the solution: whether it works, in a sentence, and the facts behind that. */
export interface Component {
  id: ComponentId;
  name: string;
  status: ComponentStatus;
  summary: string;
  details: string[];
}

export interface SystemStatus {
  checkedAt: string;
  /** `down` when something the hub needs to work is down, `degraded` when something is late or slow. */
  overall: 'ok' | 'degraded' | 'down';
  components: Component[];
}

/** The most lines the Settings row lists before it says how many more there are. */
const MAX_RESTART_LINES = 20;

/** A setting value as a sentence reads it. */
const valueWords = (value: unknown): string =>
  Array.isArray(value) ? value.join(', ') : value === '' ? 'empty' : String(value);

/** A waiting scan older than this, with a worker running, is a sign the worker is stuck or too slow. */
export const SLOW_QUEUE_MS = 10 * 60_000;

export interface StatusSources {
  version: string;
  startedAt: Date;
  /** The two probes of `/readyz`: MongoDB and Redis. */
  readiness: () => Promise<ReadinessReport>;
  workers: () => Promise<WorkerBeat[]>;
  queues: () => Promise<{ scan: QueueStats; review: QueueStats }>;
  /** How often change detection polls, 0 when it is off. Read at each check, since it can change while the hub runs. */
  pollIntervalMs: Live<number>;
  secretsKeySet: boolean;
  /** The static `ADMIN_TOKEN` is set, so a bearer token acts as an admin. */
  adminTokenSet: boolean;
  githubApp: () => Promise<{ appId: number } | undefined>;
  email: () => Promise<{ host: string } | undefined>;
  providers: () => Promise<{ enabled: number; reasoning: string | null }>;
  /** Settings the hub itself runs with an older value of than the settings now say. */
  restart?: () => readonly { key: string; label: string; running: unknown; wanted: unknown }[];
  now?: () => Date;
}

const plural = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

/** "5 minutes", "2 hours": for how long something has waited or been up. */
export function spanOf(ms: number): string {
  const s = Math.round(ms / 1_000);
  if (s < 60) return plural(s, 'second', 'seconds');
  const m = Math.round(s / 60);
  if (m < 60) return plural(m, 'minute', 'minutes');
  const h = Math.round(m / 60);
  if (h < 48) return plural(h, 'hour', 'hours');
  return plural(Math.round(h / 24), 'day', 'days');
}

/** Runs one check; a check that fails is reported as down, never thrown to the caller. */
async function attempt<T>(
  check: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await check() };
  } catch {
    return { ok: false };
  }
}

/**
 * Looks at every part the solution needs and says which are up (architecture: Deployment). It
 * only reads: no part is started, stopped or changed here. Nothing in the answer is secret, a
 * reason is a plain sentence.
 */
export function createSystemStatus(sources: StatusSources): () => Promise<SystemStatus> {
  const now = sources.now ?? (() => new Date());

  return async () => {
    const at = now();
    const [ready, workersResult, queuesResult, github, email, providers] = await Promise.all([
      attempt(sources.readiness),
      attempt(sources.workers),
      attempt(sources.queues),
      attempt(sources.githubApp),
      attempt(sources.email),
      attempt(sources.providers),
    ]);
    const components: Component[] = [];

    components.push({
      id: 'api',
      name: 'Hub API',
      status: 'up',
      summary: 'Answering requests',
      details: [
        `Version ${sources.version}`,
        `Up for ${spanOf(at.getTime() - sources.startedAt.getTime())}`,
      ],
    });

    const probe = (name: 'mongodb' | 'redis'): boolean | undefined =>
      ready.ok ? ready.value.checks.find((c) => c.name === name)?.status === 'up' : undefined;
    for (const [id, label] of [
      ['mongodb', 'MongoDB'],
      ['redis', 'Redis'],
    ] as const) {
      const up = probe(id);
      components.push({
        id,
        name: label,
        status: up === true ? 'up' : 'down',
        summary: up === true ? 'Answering' : 'Does not answer',
        details:
          up === true
            ? []
            : [
                id === 'mongodb'
                  ? 'The hub keeps everything in MongoDB, so most screens fail without it.'
                  : 'Scans and reviews are queued in Redis, so nothing can be queued without it.',
              ],
      });
    }
    const redisUp = probe('redis') === true;

    // Workers: the processes that clone and scan repos and write reviews.
    const beats = workersResult.ok ? workersResult.value : [];
    if (!redisUp || !workersResult.ok) {
      components.push({
        id: 'worker',
        name: 'Worker',
        status: 'down',
        summary: 'Cannot tell, Redis does not answer',
        details: ['Workers report to the hub through Redis.'],
      });
    } else if (beats.length === 0) {
      components.push({
        id: 'worker',
        name: 'Worker',
        status: 'down',
        summary: 'No worker is running',
        details: [
          'Scans and reviews stay queued until a worker starts.',
          'A worker is a separate process from the hub: it clones and scans the repos.',
        ],
      });
    } else {
      components.push({
        id: 'worker',
        name: 'Worker',
        status: 'up',
        summary: plural(beats.length, 'worker is running', 'workers are running'),
        details: beats.map(
          (b) =>
            `${b.id}: up for ${spanOf(at.getTime() - Date.parse(b.startedAt))}, ${plural(b.scanConcurrency, 'scan slot', 'scan slots')} and ${plural(b.reviewConcurrency, 'review slot', 'review slots')}`,
        ),
      });
    }

    // The queue: work that is waiting for a worker.
    if (!redisUp || !queuesResult.ok) {
      components.push({
        id: 'queue',
        name: 'Queue',
        status: 'down',
        summary: 'Cannot be read, Redis does not answer',
        details: [],
      });
    } else {
      const { scan, review } = queuesResult.value;
      const waiting = scan.waiting + review.waiting;
      const oldest = Math.max(scan.oldestWaitingMs ?? 0, review.oldestWaitingMs ?? 0);
      const details = [
        `Scans: ${String(scan.waiting)} waiting, ${String(scan.active)} running, ${String(scan.delayed)} waiting to retry, ${String(scan.failed)} failed`,
        `Reviews: ${String(review.waiting)} waiting, ${String(review.active)} running, ${String(review.delayed)} waiting to retry, ${String(review.failed)} failed`,
      ];
      if (waiting === 0) {
        components.push({
          id: 'queue',
          name: 'Queue',
          status: 'up',
          summary: 'Nothing is waiting',
          details,
        });
      } else if (beats.length === 0) {
        components.push({
          id: 'queue',
          name: 'Queue',
          status: 'down',
          summary: `${plural(waiting, 'job is', 'jobs are')} waiting and no worker is running`,
          details: [...details, `The oldest has waited ${spanOf(oldest)}.`],
        });
      } else if (oldest > SLOW_QUEUE_MS) {
        components.push({
          id: 'queue',
          name: 'Queue',
          status: 'degraded',
          summary: `${plural(waiting, 'job is', 'jobs are')} waiting, the oldest for ${spanOf(oldest)}`,
          details: [...details, 'A worker is running, so it may be busy, stuck or too slow.'],
        });
      } else {
        components.push({
          id: 'queue',
          name: 'Queue',
          status: 'up',
          summary: `${plural(waiting, 'job is', 'jobs are')} waiting for a free slot`,
          details,
        });
      }
    }

    // Change detection: the poll that finds pushes the webhook missed.
    const interval = read(sources.pollIntervalMs);
    if (interval === 0) {
      components.push({
        id: 'change-detection',
        name: 'Change detection',
        status: 'off',
        summary: 'Polling is switched off',
        details: ['Only webhooks start scans. Set POLL_INTERVAL_MS to turn polling on.'],
      });
    } else if (beats.length === 0) {
      components.push({
        id: 'change-detection',
        name: 'Change detection',
        status: 'down',
        summary: 'Not polling, no worker is running',
        details: ['The poll runs inside the worker.'],
      });
    } else {
      const last = beats
        .map((b) => b.lastPoll)
        .filter((p): p is NonNullable<typeof p> => p !== null)
        .sort((a, b) => b.at.localeCompare(a.at))[0];
      const everyMinutes = Math.round(interval / 60_000);
      const every = `every ${plural(everyMinutes, 'minute', 'minutes')}`;
      if (last === undefined) {
        components.push({
          id: 'change-detection',
          name: 'Change detection',
          status: 'up',
          summary: `Polls ${every}, no poll has finished yet`,
          details: [],
        });
      } else {
        const age = at.getTime() - Date.parse(last.at);
        components.push({
          id: 'change-detection',
          name: 'Change detection',
          status: age > interval * 2.5 ? 'degraded' : 'up',
          summary:
            age > interval * 2.5
              ? `Last poll finished ${spanOf(age)} ago, it should come ${every}`
              : `Polls ${every}, the last one finished ${spanOf(age)} ago`,
          details: [
            `Checked ${plural(last.checked, 'repo', 'repos')}, queued ${plural(last.queued, 'scan', 'scans')}, ${plural(last.failed, 'repo', 'repos')} could not be checked`,
          ],
        });
      }
    }

    // Setup the hub needs but cannot check by calling: it can only say whether it is set.
    components.push(
      sources.secretsKeySet
        ? { id: 'secrets-key', name: 'Encryption key', status: 'up', summary: 'Set', details: [] }
        : {
            id: 'secrets-key',
            name: 'Encryption key',
            status: 'not-configured',
            summary: 'Not set',
            details: ['Passwords and keys cannot be saved without SECRETS_ENCRYPTION_KEY.'],
          },
    );
    components.push(
      sources.adminTokenSet
        ? {
            id: 'admin-token',
            name: 'Admin token',
            status: 'up',
            summary: 'Set, and acts as an admin',
            details: [
              'ADMIN_TOKEN never expires and every request that uses it is logged as a warning and audited as admin-token.',
              'Keep it for scripts and for when nobody can sign in. To rotate or remove it, change ADMIN_TOKEN and restart the hub.',
            ],
          }
        : {
            id: 'admin-token',
            name: 'Admin token',
            status: 'off',
            summary: 'Not set',
            details: ['Only signed-in people can use the admin endpoints.'],
          },
    );
    components.push(
      !github.ok
        ? {
            id: 'github-app',
            name: 'GitHub App',
            status: 'down',
            summary: 'Cannot be read',
            details: [],
          }
        : github.value === undefined
          ? {
              id: 'github-app',
              name: 'GitHub App',
              status: 'not-configured',
              summary: 'Not connected',
              details: ['Only public repos can be read, and no reviews can be posted.'],
            }
          : {
              id: 'github-app',
              name: 'GitHub App',
              status: 'up',
              summary: `App ${String(github.value.appId)} is saved`,
              details: ['Use Test connection on the GitHub screen to check it with GitHub.'],
            },
    );
    components.push(
      !email.ok
        ? { id: 'email', name: 'Email', status: 'down', summary: 'Cannot be read', details: [] }
        : email.value === undefined
          ? {
              id: 'email',
              name: 'Email',
              status: 'not-configured',
              summary: 'Not set up',
              details: ['Nobody can be added until a mail server is saved.'],
            }
          : {
              id: 'email',
              name: 'Email',
              status: 'up',
              summary: `Sends through ${email.value.host}`,
              details: ['Use the test email on the Email screen to check it.'],
            },
    );
    components.push(
      !providers.ok
        ? {
            id: 'providers',
            name: 'Providers',
            status: 'down',
            summary: 'Cannot be read',
            details: [],
          }
        : providers.value.enabled === 0
          ? {
              id: 'providers',
              name: 'Providers',
              status: 'not-configured',
              summary: 'No provider is enabled',
              details: ['Reviews need a model: add and enable a provider.'],
            }
          : providers.value.reasoning === null
            ? {
                id: 'providers',
                name: 'Providers',
                status: 'degraded',
                summary: `${plural(providers.value.enabled, 'provider is', 'providers are')} enabled, the Reasoning role is not set`,
                details: ['Map the Reasoning role to a provider on the Providers screen.'],
              }
            : {
                id: 'providers',
                name: 'Providers',
                status: 'up',
                summary: `${plural(providers.value.enabled, 'provider is', 'providers are')} enabled, Reasoning is served by ${providers.value.reasoning}`,
                details: [],
              },
    );

    // Settings that wait for a restart: which, and which process still runs the old value.
    const waiting: {
      who: string;
      label: string;
      key: string;
      running: unknown;
      wanted: unknown;
    }[] = [
      ...(sources.restart?.() ?? []).map((p) => ({ who: 'The hub', ...p })),
      ...(workersResult.ok ? workersResult.value : []).flatMap((b) =>
        (b.pendingRestart ?? []).map((p) => ({ who: `Worker ${b.id}`, ...p })),
      ),
    ];
    components.push(
      waiting.length === 0
        ? {
            id: 'settings',
            name: 'Settings',
            status: 'up',
            summary: 'Every setting is applied',
            details: [],
          }
        : {
            id: 'settings',
            name: 'Settings',
            status: 'degraded',
            summary: `A restart is needed to apply ${plural(new Set(waiting.map((w) => w.key)).size, 'setting', 'settings')}`,
            details: [
              ...waiting
                .slice(0, MAX_RESTART_LINES)
                .map(
                  (w) =>
                    `${w.who} runs with ${w.label} ${valueWords(w.running)}, the settings say ${valueWords(w.wanted)}.`,
                ),
              ...(waiting.length > MAX_RESTART_LINES
                ? [`And ${String(waiting.length - MAX_RESTART_LINES)} more.`]
                : []),
              'Restart what is listed to apply them. The rest of the settings already apply at once.',
            ],
          },
    );

    const needed: ComponentId[] = [
      'api',
      'mongodb',
      'redis',
      'worker',
      'queue',
      'change-detection',
    ];
    const isDown = components.some((c) => needed.includes(c.id) && c.status === 'down');
    const isLate = components.some((c) => c.status === 'degraded' || c.status === 'down');
    return {
      checkedAt: at.toISOString(),
      overall: isDown ? 'down' : isLate ? 'degraded' : 'ok',
      components,
    };
  };
}
