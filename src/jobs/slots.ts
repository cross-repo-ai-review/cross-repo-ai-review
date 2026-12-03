import type { Redis } from 'ioredis';
import { QUEUE_PREFIX } from './scan-queue.js';

/**
 * Takes a slot if the name has fewer than `limit` taken, or renews the one `holder` already has.
 * Slots are leases that run out, so a worker that dies does not keep one for ever; the clock is
 * Redis's, so workers on other machines agree on when a lease ends.
 */
const ACQUIRE = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local lease = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZSCORE', KEYS[1], ARGV[3]) then
  redis.call('ZADD', KEYS[1], now + lease, ARGV[3])
  redis.call('PEXPIRE', KEYS[1], lease)
  return 1
end
if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[1]) then
  redis.call('ZADD', KEYS[1], now + lease, ARGV[3])
  redis.call('PEXPIRE', KEYS[1], lease)
  return 1
end
return 0
`;

const WAIT_MIN_MS = 100;
const WAIT_MAX_MS = 2_000;

/**
 * Counted slots shared by every worker, in Redis: at most `limit` holders of one name at a time.
 * Used for the reviews of one repo (`RepoSlots`) and for the calls to one model provider.
 */
export class Slots {
  constructor(
    private readonly redis: Pick<Redis, 'eval' | 'zrem' | 'zcount'>,
    private readonly kind: string,
    private readonly prefix: string = QUEUE_PREFIX,
  ) {}

  private key(name: string): string {
    return `${this.prefix}:${this.kind}:${name}`;
  }

  /** True when `holder` has a slot of `name` now (it may already have had one). */
  async acquire(name: string, holder: string, limit: number, leaseMs: number): Promise<boolean> {
    const taken = await this.redis.eval(ACQUIRE, 1, this.key(name), limit, leaseMs, holder);
    return taken === 1;
  }

  /**
   * Waits until `holder` has a slot, looking again after 100 ms and backing off to 2 s. Throws the
   * signal's reason if it aborts first.
   */
  async wait(
    name: string,
    holder: string,
    limit: number,
    leaseMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    for (let pause = WAIT_MIN_MS; ; pause = Math.min(pause * 2, WAIT_MAX_MS)) {
      signal?.throwIfAborted();
      if (await this.acquire(name, holder, limit, leaseMs)) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pause);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  /** Gives the slot back; a holder that has none is no error. */
  async release(name: string, holder: string): Promise<void> {
    await this.redis.zrem(this.key(name), holder);
  }

  /** How many slots of `name` are taken and not run out, for tests and logs. */
  async taken(name: string): Promise<number> {
    return this.redis.zcount(this.key(name), Date.now(), '+inf');
  }
}
