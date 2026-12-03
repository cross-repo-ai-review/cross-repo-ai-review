import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { ATTEMPT_LIMITS, ATTEMPT_WINDOW_MS, AttemptStore } from '../../src/users/attempts.js';
import { emptyDatabase } from '../helpers/mongo.js';

describe('failed sign-in counters', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let clock: number;
  let store: AttemptStore;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('attempts');
    await emptyDatabase(db);
    await runMigrations(db);
    clock = Date.parse('2026-11-10T10:00:00Z');
    store = new AttemptStore(db, { now: () => new Date(clock) });
  });

  const fail = async (kind: 'username' | 'ip', value: string, times: number) => {
    for (let i = 0; i < times; i += 1) await store.recordFailure(kind, value);
  };
  const check = (username?: string, ip?: string) =>
    store.retryAfterSeconds([
      { kind: 'username', value: username },
      { kind: 'ip', value: ip },
    ]);

  it('lets a username fail nine times and blocks the tenth', async () => {
    await fail('username', 'alice', ATTEMPT_LIMITS.username - 1);
    expect(await check('alice')).toBeUndefined();
    await fail('username', 'alice', 1);
    expect(await check('alice')).toBe(ATTEMPT_WINDOW_MS / 1_000);
  });

  it('counts a name that does not exist like any other, so the counter reveals nothing', async () => {
    await fail('username', 'nobody@nowhere.example', ATTEMPT_LIMITS.username);
    expect(await check('nobody@nowhere.example')).toBeGreaterThan(0);
  });

  it('keeps one username from blocking another', async () => {
    await fail('username', 'alice', ATTEMPT_LIMITS.username);
    expect(await check('bob')).toBeUndefined();
  });

  it('blocks an address after 50 failures, whatever the usernames', async () => {
    await fail('ip', '203.0.113.9', ATTEMPT_LIMITS.ip - 1);
    expect(await check('anyone', '203.0.113.9')).toBeUndefined();
    await fail('ip', '203.0.113.9', 1);
    expect(await check('anyone', '203.0.113.9')).toBeGreaterThan(0);
    expect(await check('anyone', '203.0.113.10')).toBeUndefined();
  });

  it('says how long is left, and never more than the window', async () => {
    await fail('username', 'alice', ATTEMPT_LIMITS.username);
    clock += 5 * 60_000;
    expect(await check('alice')).toBe(10 * 60);
    clock += 10 * 60_000 - 1_000;
    expect(await check('alice')).toBe(1);
  });

  it('starts counting again once the window has passed', async () => {
    await fail('username', 'alice', ATTEMPT_LIMITS.username);
    clock += ATTEMPT_WINDOW_MS;
    expect(await check('alice')).toBeUndefined();
    await fail('username', 'alice', 1);
    expect(await check('alice')).toBeUndefined();
    expect(await db.collection('auth_attempts').countDocuments()).toBe(1);
  });

  it('forgets a username after a success', async () => {
    await fail('username', 'alice', ATTEMPT_LIMITS.username);
    await store.clear('username', 'alice');
    expect(await check('alice')).toBeUndefined();
  });

  it('counts concurrent failures without losing any', async () => {
    await Promise.all(
      Array.from({ length: ATTEMPT_LIMITS.username }, () =>
        store.recordFailure('username', 'alice'),
      ),
    );
    expect(await check('alice')).toBeGreaterThan(0);
  });

  it('stores only a hash of the username and address', async () => {
    await fail('username', 'alice@acme.com', 1);
    await fail('ip', '203.0.113.9', 1);
    const text = JSON.stringify(await db.collection('auth_attempts').find().toArray());
    expect(text).not.toContain('alice');
    expect(text).not.toContain('203.0.113');
  });

  it('has the indexes that keep a counter unique and remove it when it expires', async () => {
    const indexes = await db.collection('auth_attempts').indexes();
    expect(indexes.find((i) => i.key.key === 1 && i.key.kind === 1)?.unique).toBe(true);
    expect(indexes.find((i) => i.key.expiresAt === 1)?.expireAfterSeconds).toBe(0);
  });
});
