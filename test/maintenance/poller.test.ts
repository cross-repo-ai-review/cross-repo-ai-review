import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { GitHosts } from '../../src/hosts/registry.js';
import type { GitHostAdapter, RepoRef } from '../../src/hosts/types.js';
import { ScanJobs, type ScanKey } from '../../src/jobs/scan-jobs.js';
import { AppError } from '../../src/lib/errors.js';
import { createLogger } from '../../src/lib/logger.js';
import { pollOnce, type PollQueue } from '../../src/maintenance/poller.js';
import { mfeHost, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const silent = createLogger('silent');

describe('polling', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let jobs: ScanJobs;
  let heads: Record<string, () => string | Promise<string>>;
  let enqueued: { key: ScanKey; force: boolean }[];
  let lookups: string[];

  const adapter: GitHostAdapter = {
    id: 'github',
    assertRepoUrl: () => undefined,
    cloneAccess: () => Promise.reject(new Error('polling never clones')),
    headOf: async (repo: RepoRef) => {
      lookups.push(repo.repoId);
      const head = heads[repo.repoId];
      if (head === undefined) throw new Error(`no head scripted for ${repo.repoId}`);
      return head();
    },
  };
  const queue: PollQueue = {
    enqueue: async (key, options) => {
      enqueued.push({ key, force: options?.force === true });
      return jobs.register(key, { reset: options?.force === true });
    },
  };

  const poll = (concurrency = 4, hosts = new GitHosts([adapter])) =>
    pollOnce({ store: () => Promise.resolve(store), hosts, queue, logger: silent, concurrency });

  const register = (repoId: string, extra: { enabled?: boolean; host?: string } = {}) =>
    store.registerRepo({
      repoId,
      gitUrl: `https://github.com/acme/${repoId}.git`,
      trackedBranch: 'main',
      host: extra.host ?? 'github',
      ...(extra.enabled !== undefined && { enabled: extra.enabled }),
    });

  /** Makes `commit` the commit the brain of `repoId` was built from. */
  async function scanned(repoId: string, commit: string) {
    const { profile, result } = await scanFiles(repoId, mfeHost(['Button']));
    await store.saveVersion({ repoId, commitSha: commit, stack: profile, result });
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
    db = client.db('poll');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    jobs = new ScanJobs(db);
    heads = {};
    enqueued = [];
    lookups = [];
  });

  it('does nothing for a repo whose brain is at the head of its branch', async () => {
    await register('host');
    await scanned('host', sha(1));
    heads.host = () => sha(1);
    expect(await poll()).toMatchObject({ checked: 1, upToDate: 1, queued: 0, failed: [] });
    expect(enqueued).toEqual([]);
  });

  it('queues an incremental scan of a head the brain has not seen', async () => {
    await register('host');
    await scanned('host', sha(1));
    heads.host = () => sha(2);
    expect(await poll()).toMatchObject({ checked: 1, upToDate: 0, queued: 1 });
    expect(enqueued).toEqual([
      { key: { repoId: 'host', sha: sha(2), type: 'incremental' }, force: false },
    ]);
  });

  it('scans a repo that has never been scanned', async () => {
    await register('fresh');
    heads.fresh = () => sha(7);
    expect(await poll()).toMatchObject({ queued: 1 });
    expect(enqueued[0]?.key).toEqual({ repoId: 'fresh', sha: sha(7), type: 'incremental' });
  });

  it('asks for the very scan a webhook asks for, so the two are one job', async () => {
    await register('host');
    heads.host = () => sha(2);
    await queue.enqueue({ repoId: 'host', sha: sha(2), type: 'incremental' });
    await poll();
    await poll();
    expect(await db.collection('scan_jobs').countDocuments({ repoId: 'host' })).toBe(1);
  });

  it('leaves a scan that is running alone', async () => {
    await register('host');
    heads.host = () => sha(2);
    const key: ScanKey = { repoId: 'host', sha: sha(2), type: 'incremental' };
    await jobs.register(key);
    await jobs.markRunning(key, 1);
    expect(await poll()).toMatchObject({ queued: 0, inFlight: 1 });
  });

  it('does not retry a scan of the head that died, and says so', async () => {
    await register('host');
    heads.host = () => sha(2);
    const key: ScanKey = { repoId: 'host', sha: sha(2), type: 'incremental' };
    await jobs.register(key);
    await jobs.markFailed(
      key,
      { code: 'GIT_REPO_TOO_LARGE', message: 'x' },
      { final: true, attempts: 1 },
    );
    expect(await poll()).toMatchObject({ queued: 0, dead: 1 });
    expect(enqueued.every((e) => !e.force)).toBe(true);
    expect((await jobs.get(key))?.status).toBe('dead');
  });

  describe('when the head was scanned but an older commit is the current version', () => {
    // An older scan retried and finished after the newer one.
    async function outOfOrder() {
      await register('host');
      await scanned('host', sha(1));
      const key: ScanKey = { repoId: 'host', sha: sha(2), type: 'incremental' };
      await jobs.register(key);
      await jobs.markSucceeded(key, { version: 1 });
      return key;
    }

    it('scans the head again', async () => {
      const key = await outOfOrder();
      heads.host = () => sha(2);
      expect(await poll()).toMatchObject({ corrected: 1, queued: 0 });
      expect(enqueued.at(-1)).toEqual({ key, force: true });
      expect((await jobs.get(key))?.status).toBe('queued');
    });

    it('does not, when the branch moved on while it looked: a newer push is on its way', async () => {
      await outOfOrder();
      const answers = [sha(2), sha(3)];
      heads.host = () => answers.shift() ?? sha(3);
      expect(await poll()).toMatchObject({ corrected: 0 });
      expect(enqueued.every((e) => !e.force)).toBe(true);
    });
  });

  it('looks after enabled repos of hosts that have an adapter, and no others', async () => {
    await register('on');
    await register('off', { enabled: false });
    await register('elsewhere', { host: 'local' });
    heads.on = () => sha(1);
    expect(await poll()).toMatchObject({ checked: 1 });
    expect(lookups).toEqual(['on']);
  });

  it('keeps going when one repo cannot be checked, and says which and why', async () => {
    for (const id of ['a', 'b', 'c']) await register(id);
    heads.a = () => sha(1);
    heads.b = () => {
      throw new AppError('GITHUB_APP_NOT_INSTALLED', 'x', 404);
    };
    heads.c = () => Promise.reject(new Error('boom'));
    const report = await poll();
    expect(report).toMatchObject({ checked: 3, queued: 1 });
    expect(report.failed).toEqual([
      { repoId: 'b', code: 'GITHUB_APP_NOT_INSTALLED' },
      { repoId: 'c', code: 'UNKNOWN' },
    ]);
  });

  it('looks up no more branches at once than it was told to, and every repo once', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `r${String(i)}`);
    for (const id of ids) {
      await register(id);
      heads[id] = async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 15));
        running -= 1;
        return sha(1);
      };
    }
    let running = 0;
    let peak = 0;
    expect(await poll(3)).toMatchObject({ checked: 9, queued: 9 });
    expect(peak).toBe(3);
    expect([...lookups].sort()).toEqual(ids);
  });

  it('is quiet when there are no repos', async () => {
    expect(await poll()).toEqual({
      checked: 0,
      upToDate: 0,
      queued: 0,
      inFlight: 0,
      dead: 0,
      corrected: 0,
      failed: [],
    });
  });
});
