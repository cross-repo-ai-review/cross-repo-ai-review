import { spawn } from 'node:child_process';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BrainLockedError } from '../../src/brain/errors.js';
import { BrainLocks } from '../../src/brain/lock.js';
import { BrainStore, type SaveVersionInput } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { mfeHost, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const T0 = new Date('2026-10-30T10:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

// A real single-node replica set; every lock operation is an atomic update against it.
describe('brain lock', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let locks: BrainLocks;
  let dbName: string;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    dbName = 'lock';
    db = client.db(dbName);
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    locks = new BrainLocks(db);
  });

  const input = async (components: string[], commitSha: string): Promise<SaveVersionInput> => {
    const { profile, result } = await scanFiles('host', mfeHost(components));
    return { repoId: 'host', commitSha, stack: profile, result };
  };

  describe('acquiring', () => {
    it('gives the lock to exactly one of many workers racing for a new repo', async () => {
      const workers = Array.from({ length: 12 }, (_, i) => `worker-${i}`);
      const results = await Promise.all(
        workers.map((w) => locks.acquire('host', w, 'sha', { ttlMs: 60_000, now: T0 })),
      );
      const winners = results.flatMap((r, i) => (r === undefined ? [] : [workers[i]]));
      expect(winners).toHaveLength(1);
      expect(await locks.get('host')).toMatchObject({
        lockOwner: winners[0],
        state: 'updating',
        currentVersion: 0,
        targetSha: 'sha',
      });
      expect(await db.collection(COLLECTIONS.brains).countDocuments()).toBe(1);
    });

    it('refuses a second worker while the lock is live, and takes over once it expires', async () => {
      expect(await locks.acquire('host', 'a', 'one', { ttlMs: 1_000, now: T0 })).toBeDefined();
      expect(
        await locks.acquire('host', 'b', 'two', { ttlMs: 1_000, now: at(500) }),
      ).toBeUndefined();
      expect(
        await locks.acquire('host', 'b', 'two', { ttlMs: 1_000, now: at(999) }),
      ).toBeUndefined();

      const taken = await locks.acquire('host', 'b', 'two', { ttlMs: 1_000, now: at(1_001) });
      expect(taken).toMatchObject({ lockOwner: 'b', targetSha: 'two', state: 'updating' });
    });

    it('lets a heartbeat keep the lock past its original expiry', async () => {
      await locks.acquire('host', 'a', 'one', { ttlMs: 1_000, now: T0 });
      expect(await locks.heartbeat('host', 'a', { ttlMs: 1_000, now: at(800) })).toBe(true);
      // Without the heartbeat the lock would have expired at 1,000.
      expect(
        await locks.acquire('host', 'b', 'two', { ttlMs: 1_000, now: at(1_500) }),
      ).toBeUndefined();
      expect(
        await locks.acquire('host', 'b', 'two', { ttlMs: 1_000, now: at(1_801) }),
      ).toBeDefined();
    });

    it('stops a worker whose lock was taken over from heartbeating, switching or releasing', async () => {
      await locks.acquire('host', 'old', 'one', { ttlMs: 1_000, now: T0 });
      await locks.acquire('host', 'new', 'two', { ttlMs: 1_000, now: at(2_000) });

      expect(await locks.heartbeat('host', 'old', { ttlMs: 1_000, now: at(2_100) })).toBe(false);
      expect(await locks.switchTo('host', 'old', 7, 'stale-sha', at(2_100))).toBe(false);
      expect(await locks.release('host', 'old', 'stale', at(2_100))).toBe(false);
      // The new holder is untouched.
      expect(await locks.get('host')).toMatchObject({
        lockOwner: 'new',
        state: 'updating',
        currentVersion: 0,
        commitSha: null,
      });
    });
  });

  describe('updating', () => {
    it('makes a version current only when the update switches, so readers never see a half-written one', async () => {
      await store.saveVersion(await input(['Button'], 'a1'));
      expect(await store.getBrain('host')).toMatchObject({
        currentVersion: 1,
        commitSha: 'a1',
        state: 'fresh',
        lockOwner: null,
      });

      const next = await input(['Button', 'Card'], 'b2');
      await store.updateBrain('host', { targetSha: 'b2' }, async (writer) => {
        // Mid-update: the pointer still names version 1, and the brain says it is updating.
        expect((await store.currentVersion('host'))?.commitSha).toBe('a1');
        expect(await store.getBrain('host')).toMatchObject({
          state: 'updating',
          currentVersion: 1,
          targetSha: 'b2',
        });
        expect((await store.currentVersions()).map((v) => v.commitSha)).toEqual(['a1']);
        await writer.saveVersion(next);
      });
      expect((await store.currentVersion('host'))?.commitSha).toBe('b2');
      expect(await store.getBrain('host')).toMatchObject({ currentVersion: 2, state: 'fresh' });
    });

    it('stores a proposed version without making it current', async () => {
      await store.saveVersion(await input(['Button'], 'a1'));
      const proposed = await input(['Button', 'Card'], 'pr');
      expect(await store.saveVersion(proposed, { makeCurrent: false })).toEqual({
        version: 2,
        created: true,
      });
      expect((await store.currentVersion('host'))?.version).toBe(1);
      expect((await store.latestVersion('host'))?.version).toBe(2);
      expect((await store.currentVersions()).map((v) => v.version)).toEqual([1]);
      expect(await store.getBrain('host')).toMatchObject({ currentVersion: 1, state: 'fresh' });
    });

    it('marks the brain stale on failure, keeps the current version, and lets the next worker straight in', async () => {
      await store.saveVersion(await input(['Button'], 'a1'));
      await expect(
        store.updateBrain('host', { targetSha: 'b2' }, () =>
          Promise.reject(new Error('extractor blew up')),
        ),
      ).rejects.toThrow('extractor blew up');
      expect(await store.getBrain('host')).toMatchObject({
        state: 'stale',
        currentVersion: 1,
        lockOwner: null,
        targetSha: 'b2',
      });
      // No need to wait for an expiry: the lock was handed back.
      await store.saveVersion(await input(['Button', 'Card'], 'b2'));
      expect(await store.getBrain('host')).toMatchObject({ state: 'fresh', currentVersion: 2 });
    });

    it('hands the lock back when it finishes without saving anything', async () => {
      await store.updateBrain('host', { targetSha: 'a1' }, () => Promise.resolve());
      expect(await store.getBrain('host')).toMatchObject({ state: 'stale', currentVersion: 0 });
      await store.saveVersion(await input(['Button'], 'a1'));
      await store.updateBrain('host', { targetSha: 'a1' }, () => Promise.resolve());
      expect(await store.getBrain('host')).toMatchObject({ state: 'fresh', currentVersion: 1 });
    });

    it('refuses a second update while the first runs, and allows it when the first ends', async () => {
      let release = (): void => undefined;
      const hold = new Promise<void>((resolve) => (release = resolve));
      const first = store.updateBrain('host', { targetSha: 'a1', workerId: 'first' }, () => hold);
      await sleep(50);
      await expect(
        store.updateBrain('host', { targetSha: 'b2', workerId: 'second' }, () => Promise.resolve()),
      ).rejects.toMatchObject({ code: 'BRAIN_LOCKED', status: 409 });
      // The refusal says when the holder's lease runs out, so the caller can wait for it.
      const refused = await store
        .updateBrain('host', { targetSha: 'c3', workerId: 'third' }, () => Promise.resolve())
        .catch((error: unknown) => error);
      expect((refused as BrainLockedError).retryAt).toEqual(
        (await store.getBrain('host'))?.lockExpiresAt,
      );
      release();
      await first;
      await expect(
        store.updateBrain('host', { targetSha: 'b2', workerId: 'second' }, () => Promise.resolve()),
      ).resolves.toBeUndefined();
    });

    it('keeps the lock with heartbeats well past its lifetime', async () => {
      await store.updateBrain(
        'host',
        { targetSha: 'a1', workerId: 'slow', ttlMs: 300, heartbeatMs: 50 },
        async () => {
          await sleep(900); // three lock lifetimes
          expect(
            await locks.acquire('host', 'thief', 'x', { ttlMs: 300, now: new Date() }),
          ).toBeUndefined();
        },
      );
      expect(await locks.get('host')).toMatchObject({ lockOwner: null });
    });

    it('aborts a writer that lost its lock, and never makes its version current', async () => {
      await store.saveVersion(await input(['Button'], 'a1'));
      const next = await input(['Button', 'Card'], 'b2');
      await expect(
        store.updateBrain(
          'host',
          { targetSha: 'b2', workerId: 'stalled', ttlMs: 400, heartbeatMs: 40 },
          async (writer) => {
            // Another worker takes over while this one is stalled.
            await db
              .collection(COLLECTIONS.brains)
              .updateOne(
                { repoId: 'host' },
                { $set: { lockOwner: 'thief', lockExpiresAt: new Date(Date.now() + 60_000) } },
              );
            await sleep(200);
            expect(writer.signal.aborted).toBe(true);
            await writer.saveVersion(next);
          },
        ),
      ).rejects.toMatchObject({ code: 'BRAIN_LOCK_LOST' });
      // The thief still holds it, and nothing the stalled worker did became current.
      expect(await locks.get('host')).toMatchObject({
        lockOwner: 'thief',
        state: 'updating',
        currentVersion: 1,
        commitSha: 'a1',
      });
    });

    it('rejects timings that cannot work', async () => {
      await expect(
        store.updateBrain('host', { targetSha: 'x', ttlMs: 100, heartbeatMs: 100 }, () =>
          Promise.resolve(),
        ),
      ).rejects.toThrow(RangeError);
    });
  });

  describe('crash recovery', () => {
    it('lets the next worker recover after a worker process is killed mid-update', async () => {
      await store.saveVersion(await input(['Button'], 'a1'));
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', 'test/helpers/hold-lock.ts', replSet.getUri(), dbName, 'host', '1500'],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error('child never took the lock'));
          }, 20_000);
          child.stdout.on('data', (chunk: Buffer) => {
            if (chunk.toString().includes('LOCKED')) {
              clearTimeout(timer);
              resolve();
            }
          });
          child.on('exit', () => {
            reject(new Error('child exited early'));
          });
        });

        // While the worker is alive, nobody else gets in.
        await expect(
          store.updateBrain('host', { targetSha: 'x' }, () => Promise.resolve()),
        ).rejects.toMatchObject({ code: 'BRAIN_LOCKED' });

        child.kill('SIGKILL');
        // Readers keep the committed version throughout; the dead worker's version is not current.
        expect((await store.currentVersion('host'))?.version).toBe(1);
        expect((await store.latestVersion('host'))?.commitSha).toBe('doomed');

        // The lock expires one lifetime after the last heartbeat; then the next worker recovers.
        const next = await input(['Button', 'Card'], 'b2');
        const deadline = Date.now() + 10_000;
        let saved;
        while (saved === undefined && Date.now() < deadline) {
          try {
            saved = await store.saveVersion(next);
          } catch (error) {
            if ((error as { code?: string }).code !== 'BRAIN_LOCKED') throw error;
            await sleep(100);
          }
        }
        // Version 2 was the dead worker's unfinished one, so the recovered update is version 3.
        expect(saved).toEqual({ version: 3, created: true });
        expect(await store.getBrain('host')).toMatchObject({
          state: 'fresh',
          currentVersion: 3,
          commitSha: 'b2',
          lockOwner: null,
        });
      } finally {
        child.kill('SIGKILL');
      }
    }, 60_000);
  });

  it('keeps exactly one control record per repo', async () => {
    const unique = (await db.collection(COLLECTIONS.brains).indexes())
      .filter((i) => i.unique === true)
      .map((i) => i.key);
    expect(unique).toContainEqual({ repoId: 1 });
  });
});
