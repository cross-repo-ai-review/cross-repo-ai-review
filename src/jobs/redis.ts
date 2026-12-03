import { Redis } from 'ioredis';
import type { Logger } from 'pino';

export function createRedisClient(url: string, logger: Logger): Redis {
  const client = new Redis(url, {
    // Fail commands fast while disconnected, so readiness reports "down" instead of hanging.
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
  });
  client.on('error', (err: Error) => {
    logger.warn({ err }, 'redis connection error');
  });
  return client;
}

export async function pingRedis(client: Redis): Promise<void> {
  await client.ping();
}

/**
 * A connection for BullMQ. Unlike the readiness client, commands wait while Redis is away
 * (`maxRetriesPerRequest: null`, which BullMQ requires of a worker's connection), so a restart
 * of Redis delays the queue instead of failing jobs.
 */
export function createQueueConnection(url: string, logger: Logger): Redis {
  const client = new Redis(url, { maxRetriesPerRequest: null });
  client.on('error', (err: Error) => {
    logger.warn({ err }, 'queue redis connection error');
  });
  return client;
}
