import type { RollupReport } from '../../src/analytics/rollup.js';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { GitHosts } from '../../src/hosts/registry.js';
import type { GitHostAdapter, RepoRef } from '../../src/hosts/types.js';
import { ScanJobs, type ScanKey } from '../../src/jobs/scan-jobs.js';
import { createLogger } from '../../src/lib/logger.js';
import type { PollQueue } from '../../src/maintenance/poller.js';
import { reconcile, reposForDay } from '../../src/maintenance/reconcile.js';
import type { RetentionReport } from '../../src/maintenance/retention.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const silent = createLogger('silent');
const DAY = 86_400_000;
/** Day 20_000 since the epoch; 20_000 % 7 === 1. */
const NIGHT = new Date(20_000 * DAY + 3 * 3_600_000);

describe('reposForDay', () => {
  const repos = (n: number) => Array.from({ length: n }, (_, i) => ({ repoId: `r${String(i)}` }));

  it('gives every repo exactly one turn in a cycle, whatever day the cycle starts', () => {
    for (const start of [0, 1, 20_000, 20_003]) {
      const turns = Array.from({ length: 7 }, (_, d) =>
        reposForDay(repos(12), start + d, 7).map((r) => r.repoId),
      );
      expect(turns.flat().sort()).toEqual(
        repos(12)
          .map((r) => r.repoId)
          .sort(),
      );
      for (const turn of turns) expect(turn.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('takes the repos in id order, so the share does not depend on how they were listed', () => {
    const shuffled = [{ repoId: 'c' }, { repoId: 'a' }, { repoId: 'd' }, { repoId: 'b' }];
    expect(reposForDay(shuffled, 0, 2).map((r) => r.repoId)).toEqual(['a', 'c']);
    expect(reposForDay(shuffled, 1, 2).map((r) => r.repoId)).toEqual(['b', 'd']);
  });

  it('takes everything when the cycle is one day, and nothing for an empty list', () => {
    expect(reposForDay(repos(3), 12345, 1)).toHaveLength(3);
    expect(reposForDay([], 5, 7)).toEqual([]);
  });

  it('does not change the list it is given', () => {
    const list = [{ repoId: 'b' }, { repoId: 'a' }];
    reposForDay(list, 0, 1);
    expect(list.map((r) => r.repoId)).toEqual(['b', 'a']);
  });
});

describe('nightly reconciliation', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let jobs: ScanJobs;
  let heads: Record<string, () => string>;
  let enqueued: { key: ScanKey; force: boolean }[];

  const adapter: GitHostAdapter = {
    id: 'github',
    assertRepoUrl: () => undefined,
    cloneAccess: () => Promise.reject(new Error('reconciliation never clones')),
    headOf: (repo: RepoRef) => {
      const head = heads[repo.repoId];
      return head === undefined
        ? Promise.reject(new Error(`no head for ${repo.repoId}`))
        : Promise.resolve(head());
    },
  };
  const queue: PollQueue = {
    enqueue: async (key, options) => {
      enqueued.push({ key, force: options?.force === true });
      return jobs.register(key, { reset: options?.force === true });
    },
  };

  const run = (
    over: {
      store?: BrainStore;
      cycleDays?: number;
      now?: Date;
      retain?: () => Promise<RetentionReport>;
      rollUp?: () => Promise<RollupReport>;
    } = {},
  ) =>
    reconcile({
      ...(over.retain === undefined ? {} : { retain: over.retain }),
      ...(over.rollUp === undefined ? {} : { rollUp: over.rollUp }),
      store: () => Promise.resolve(over.store ?? store),
      hosts: new GitHosts([adapter]),
      queue,
      logger: silent,
      cycleDays: over.cycleDays ?? 7,
      now: () => over.now ?? NIGHT,
    });

  const register = (repoId: string, enabled = true, host = 'github') =>
    store.registerRepo({
      repoId,
      gitUrl: `https://github.com/acme/${repoId}.git`,
      trackedBranch: 'main',
      host,
      enabled,
    });

  async function scanned(repoId: string, files: Record<string, string>) {
    const { profile, result } = await scanFiles(repoId, files);
    await store.saveVersion({ repoId, commitSha: sha(1), stack: profile, result });
  }

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('reconcile');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    jobs = new ScanJobs(db);
    heads = {};
    enqueued = [];
  });

  describe('the reverse index', () => {
    it('is recomputed from the current versions, and a drifted one is repaired', async () => {
      await register('host');
      await register('cart');
      await scanned('host', mfeHost(['Button']));
      await scanned('cart', mfeRemote('cart', ['Button'], true));
      // Versions exist but nothing built the index: drift.
      expect(await store.consumersOfProvider('host')).toEqual([]);

      const first = await run();
      expect(first).toMatchObject({ indexRepaired: true });
      expect(first.indexChanged).toBeGreaterThan(0);
      expect((await store.consumersOfProvider('host')).length).toBeGreaterThan(0);

      expect(await run()).toMatchObject({ indexRepaired: true, indexChanged: 0 });
    });

    it('removes an entry that no version supports', async () => {
      await register('host');
      await register('cart');
      await scanned('host', mfeHost(['Button']));
      await scanned('cart', mfeRemote('cart', ['Button'], true));
      await run();
      const kept = await db.collection('reverse_index').countDocuments();
      const stray = await db.collection('reverse_index').findOne({});
      await db.collection('reverse_index').insertOne({
        ...stray,
        _id: undefined,
        consumerRepo: 'ghost',
      });
      expect(await run()).toMatchObject({ indexChanged: 1 });
      expect(await db.collection('reverse_index').countDocuments()).toBe(kept);
    });

    it('is skipped, not failed, while another updater is running', async () => {
      const busy = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === 'requestIndexUpdate')
            return () =>
              Promise.resolve({
                ran: false,
                passes: 0,
                written: { upserted: 0, deleted: 0, unchanged: 0 },
                reports: [],
              });
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
      await register('host');
      heads.host = () => sha(1);
      const report = await run({ store: busy, cycleDays: 1 });
      expect(report).toMatchObject({ indexRepaired: false, indexChanged: 0 });
      expect(report.rescanned).toEqual(['host']);
    });
  });

  describe('the rescans', () => {
    it('rescans in full the repos whose turn it is, at the head, forcing a finished scan to run again', async () => {
      const ids = Array.from({ length: 7 }, (_, i) => `repo-${String(i)}`);
      for (const id of ids) {
        await register(id);
        heads[id] = () => sha(5);
      }
      // 20_000 % 7 === 1: the second repo in id order.
      const key: ScanKey = { repoId: 'repo-1', sha: sha(5), type: 'full' };
      await jobs.register(key);
      await jobs.markSucceeded(key, { version: 1 });

      expect((await run()).rescanned).toEqual(['repo-1']);
      expect(enqueued).toEqual([{ key, force: true }]);
      expect((await jobs.get(key))?.status).toBe('queued');
    });

    it('moves on to the next repos the next night', async () => {
      for (const id of ['a', 'b', 'c']) {
        await register(id);
        heads[id] = () => sha(1);
      }
      const nights = [0, 1, 2].map((d) => new Date(NIGHT.getTime() + d * DAY));
      const seen: string[] = [];
      for (const now of nights) seen.push(...(await run({ now, cycleDays: 3 })).rescanned);
      expect(seen.sort()).toEqual(['a', 'b', 'c']);
    });

    it('does not disturb a scan that is running', async () => {
      await register('host');
      heads.host = () => sha(1);
      const key: ScanKey = { repoId: 'host', sha: sha(1), type: 'full' };
      await jobs.register(key);
      await jobs.markRunning(key, 1);
      await run({ cycleDays: 1 });
      expect((await jobs.get(key))?.status).toBe('running');
    });

    it('skips disabled repos and repos of a host without an adapter', async () => {
      await register('on');
      await register('off', false);
      await register('local-one', true, 'local');
      for (const id of ['on', 'off', 'local-one']) heads[id] = () => sha(1);
      expect((await run({ cycleDays: 1 })).rescanned).toEqual(['on']);
    });

    it('queues the others when one repo cannot be reached, and says which and why', async () => {
      for (const id of ['a', 'b', 'c']) await register(id);
      heads.a = () => sha(1);
      heads.c = () => sha(1);
      const report = await run({ cycleDays: 1 });
      expect(report.rescanned).toEqual(['a', 'c']);
      expect(report.failed).toEqual([{ repoId: 'b', code: 'UNKNOWN' }]);
    });

    it('is quiet when there are no repos', async () => {
      expect(await run()).toEqual({
        indexRepaired: true,
        indexChanged: 0,
        rescanned: [],
        failed: [],
      });
    });
  });

  describe('retention', () => {
    const removed: RetentionReport = {
      versions: { dryRun: false, repos: 1, versions: 3, entries: 9 },
      scanJobs: { succeeded: 2, dead: 0 },
      repos: { purged: [], busy: [] },
    };

    it('runs the clean-up after the index repair and reports what it removed', async () => {
      await register('host');
      heads.host = () => sha(5);
      const order: string[] = [];
      const report = await run({
        retain: () => {
          order.push('retain');
          return Promise.resolve(removed);
        },
      });
      expect(report.retention).toEqual(removed);
      expect(order).toEqual(['retain']);
    });

    it('does not let a failing clean-up stop the nightly rescans', async () => {
      await register('host');
      heads.host = () => sha(5);
      const report = await run({
        cycleDays: 1,
        retain: () => Promise.reject(new Error('disk full')),
      });
      expect(report.retention).toBeUndefined();
      expect(report.rescanned).toEqual(['host']);
    });

    it('is off when no clean-up is given', async () => {
      expect(await run()).not.toHaveProperty('retention');
    });
  });

  describe('the analytics rollup', () => {
    const rolled: RollupReport = { days: 2, rows: 5, rolledUpTo: new Date('2026-11-20T00:00:00Z') };

    it('runs after the clean-up and reports what it recomputed', async () => {
      await register('host');
      heads.host = () => sha(5);
      const order: string[] = [];
      const report = await run({
        retain: () => {
          order.push('retain');
          return Promise.resolve({
            versions: { dryRun: false, repos: 0, versions: 0, entries: 0 },
            scanJobs: { succeeded: 0, dead: 0 },
            repos: { purged: [], busy: [] },
          });
        },
        rollUp: () => {
          order.push('rollUp');
          return Promise.resolve(rolled);
        },
      });
      expect(report.analytics).toEqual(rolled);
      expect(order).toEqual(['retain', 'rollUp']);
    });

    it('does not let a failing rollup stop the nightly rescans', async () => {
      await register('host');
      heads.host = () => sha(5);
      const report = await run({
        cycleDays: 1,
        rollUp: () => Promise.reject(new Error('db busy')),
      });
      expect(report.analytics).toBeUndefined();
      expect(report.rescanned).toEqual(['host']);
    });

    it('is off when none is given', async () => {
      expect(await run()).not.toHaveProperty('analytics');
    });
  });
});
