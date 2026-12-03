import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';

/** Where the queue tests find Redis: CI sets it from its service container. */
export const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

/**
 * Connects to Redis for a test, or fails with the command that starts one. The queue tests do
 * not skip without Redis: a skipped test looks like a passed one.
 */
export async function connectRedis(): Promise<Redis> {
  const client = new Redis(REDIS_URL, {
    maxRetriesPerRequest: null,
    lazyConnect: true,
    retryStrategy: () => null,
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.ping();
    return client;
  } catch (error) {
    client.disconnect();
    throw new Error(
      `The queue tests need Redis at ${REDIS_URL}. Start one with "docker compose up -d redis", or set REDIS_URL.`,
      { cause: error },
    );
  }
}

/** A queue prefix of its own, so tests never see each other's jobs. */
export const uniquePrefix = (): string => `crr-test-${randomUUID().slice(0, 8)}`;

/** Removes everything a test left under its prefix. */
export async function dropPrefix(redis: Redis, prefix: string): Promise<void> {
  const keys = await redis.keys(`${prefix}:*`);
  if (keys.length > 0) await redis.del(...keys);
}

/** Polls until `read` returns something other than undefined, or fails after `timeoutMs`. */
export async function waitFor<T>(
  read: () => Promise<T | undefined>,
  what: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
