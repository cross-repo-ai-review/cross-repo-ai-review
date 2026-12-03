import { hostname } from 'node:os';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { QUEUE_PREFIX } from '../jobs/scan-queue.js';

/** How often a worker says it is alive, and how long that statement counts. */
export const BEAT_INTERVAL_MS = 10_000;
export const BEAT_TTL_MS = 30_000;

/** What a worker tells the hub about itself, through Redis. Nothing secret. */
export interface WorkerBeat {
  /** `host:pid`, so two workers on one machine are two workers. */
  id: string;
  startedAt: string;
  /** When this statement was written. */
  beatAt: string;
  scanConcurrency: number;
  reviewConcurrency: number;
  /** How often change detection polls the git hosts; 0 means it is off. */
  pollIntervalMs: number;
  /**
   * Settings that apply after a restart and that the settings now give another value than this
   * worker runs with. Absent from a worker older than this field.
   */
  pendingRestart?: { key: string; label: string; running: unknown; wanted: unknown }[];
  /** When this worker last finished a poll, and what it found; null before the first. */
  lastPoll: { at: string; checked: number; queued: number; failed: number } | null;
}

export type BeatInfo = Omit<WorkerBeat, 'id' | 'beatAt'>;

const keyOf = (prefix: string, id: string) => `${prefix}:worker:${id}`;

export interface Heartbeat {
  id: string;
  /** Stops the beat and removes the key at once, so a clean shutdown is seen as one. */
  close(): Promise<void>;
}

/**
 * Writes a short-lived key every few seconds. A worker that stops, crashes or loses its network
 * stops writing, and its key expires: the hub counts the keys that are there. No key, no worker.
 */
export function startHeartbeat(options: {
  connection: Redis;
  info: () => BeatInfo;
  logger: Logger;
  prefix?: string;
  id?: string;
  intervalMs?: number;
  ttlMs?: number;
  now?: () => Date;
}): Heartbeat {
  const prefix = options.prefix ?? QUEUE_PREFIX;
  const id = options.id ?? `${hostname()}:${String(process.pid)}`;
  const ttlMs = options.ttlMs ?? BEAT_TTL_MS;
  const now = options.now ?? (() => new Date());

  const beat = async (): Promise<void> => {
    const value: WorkerBeat = { ...options.info(), id, beatAt: now().toISOString() };
    await options.connection.set(keyOf(prefix, id), JSON.stringify(value), 'PX', ttlMs);
  };
  const safely = () => {
    beat().catch((err: unknown) => {
      options.logger.warn({ err }, 'worker heartbeat could not be written');
    });
  };

  safely();
  const timer = setInterval(safely, options.intervalMs ?? BEAT_INTERVAL_MS);
  timer.unref();

  return {
    id,
    async close() {
      clearInterval(timer);
      await options.connection.del(keyOf(prefix, id)).catch(() => 0);
    },
  };
}

/** The workers that have said they are alive lately, oldest first. A key that cannot be read is skipped. */
export async function readWorkers(connection: Redis, prefix = QUEUE_PREFIX): Promise<WorkerBeat[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, found] = await connection.scan(
      cursor,
      'MATCH',
      `${prefix}:worker:*`,
      'COUNT',
      100,
    );
    cursor = next;
    keys.push(...found);
  } while (cursor !== '0');
  if (keys.length === 0) return [];

  const values = await connection.mget(keys);
  const beats = values.flatMap((value): WorkerBeat[] => {
    if (value === null) return [];
    try {
      const parsed = JSON.parse(value) as Partial<WorkerBeat>;
      if (typeof parsed.id !== 'string' || typeof parsed.startedAt !== 'string') return [];
      return [parsed as WorkerBeat];
    } catch {
      return [];
    }
  });
  return beats.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}
