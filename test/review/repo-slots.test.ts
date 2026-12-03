import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RepoSlots } from '../../src/review/repo-slots.js';
import { connectRedis, dropPrefix, uniquePrefix } from '../helpers/redis.js';

const LEASE = 60_000;

describe('the slots of a repo', () => {
  let redis: Redis;
  let prefix: string;
  let slots: RepoSlots;

  beforeAll(async () => {
    redis = await connectRedis();
  });
  afterAll(() => {
    redis.disconnect();
  });
  beforeEach(() => {
    prefix = uniquePrefix();
    slots = new RepoSlots(redis, prefix);
  });
  afterEach(async () => {
    await dropPrefix(redis, prefix);
  });

  it('gives a repo as many slots as the limit and no more', async () => {
    expect(await slots.acquire('host', 'a', 2, LEASE)).toBe(true);
    expect(await slots.acquire('host', 'b', 2, LEASE)).toBe(true);
    expect(await slots.acquire('host', 'c', 2, LEASE)).toBe(false);
    expect(await slots.taken('host')).toBe(2);
  });

  it('gives a slot to the next holder when one is given back', async () => {
    await slots.acquire('host', 'a', 1, LEASE);
    expect(await slots.acquire('host', 'b', 1, LEASE)).toBe(false);
    await slots.release('host', 'a');
    expect(await slots.acquire('host', 'b', 1, LEASE)).toBe(true);
    expect(await slots.taken('host')).toBe(1);
  });

  it('keeps each repo to a share of its own', async () => {
    expect(await slots.acquire('host', 'a', 1, LEASE)).toBe(true);
    expect(await slots.acquire('cart', 'b', 1, LEASE)).toBe(true);
    expect(await slots.acquire('host', 'c', 1, LEASE)).toBe(false);
    expect(await slots.taken('cart')).toBe(1);
  });

  it('does not take a second slot for a holder that has one, and keeps the slot it has', async () => {
    expect(await slots.acquire('host', 'a', 1, LEASE)).toBe(true);
    expect(await slots.acquire('host', 'a', 1, LEASE)).toBe(true);
    expect(await slots.taken('host')).toBe(1);
    expect(await slots.acquire('host', 'b', 1, LEASE)).toBe(false);
  });

  it('takes a slot back when the lease runs out, so a worker that died does not keep it', async () => {
    expect(await slots.acquire('host', 'dead', 1, 60)).toBe(true);
    expect(await slots.acquire('host', 'b', 1, LEASE)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(await slots.acquire('host', 'b', 1, LEASE)).toBe(true);
    expect(await slots.taken('host')).toBe(1);
  });

  it('takes back the slot of a holder whose lease ran out even while others keep the repo busy', async () => {
    // a's lease is short; b's is long and keeps the repo's key alive, so only a's own lease can free a slot.
    expect(await slots.acquire('host', 'a', 2, 60)).toBe(true);
    expect(await slots.acquire('host', 'b', 2, LEASE)).toBe(true);
    expect(await slots.acquire('host', 'c', 2, LEASE)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(await slots.acquire('host', 'c', 2, LEASE)).toBe(true);
    expect(await slots.taken('host')).toBe(2);
  });

  it('lets exactly the limit of many racing holders in', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => slots.acquire('host', `h${String(i)}`, 3, LEASE)),
    );
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await slots.taken('host')).toBe(3);
  });

  it('takes it as no error when a holder gives back a slot it does not have, or twice', async () => {
    await expect(slots.release('host', 'nobody')).resolves.toBeUndefined();
    await slots.acquire('host', 'a', 1, LEASE);
    await slots.release('host', 'a');
    await expect(slots.release('host', 'a')).resolves.toBeUndefined();
    expect(await slots.taken('host')).toBe(0);
  });

  it('keeps its slots under the prefix it was given, and leaves other prefixes alone', async () => {
    const other = new RepoSlots(redis, uniquePrefix());
    await slots.acquire('host', 'a', 1, LEASE);
    expect(await other.acquire('host', 'b', 1, LEASE)).toBe(true);
    await dropPrefix(redis, prefix);
    expect(await slots.taken('host')).toBe(0);
  });

  it('clears the key by itself once the last lease is over, so an idle repo leaves nothing behind', async () => {
    await slots.acquire('host', 'a', 1, 80);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await redis.exists(`${prefix}:review-slots:host`)).toBe(0);
  });
});
