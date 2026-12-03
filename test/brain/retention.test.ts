import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pruneBrainVersions } from '../../src/brain/retention.js';
import { BrainStore } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { ScanJobs } from '../../src/jobs/scan-jobs.js';
import { createLogger } from '../../src/lib/logger.js';
import { applyRetention } from '../../src/maintenance/retention.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

const DAY = 86_400_000;
const NOW = new Date('2026-11-10T03:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const sha = (n: number) => n.toString(16).padStart(40, '0');

// Brain versions are insert-only; pruning keeps the newest ones and whatever is in use.
describe('retention', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('retention');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
  });

  /** Saves versions 1..n of `repoId`, each with different content, so each is a new version. */
  async function saveVersions(
    repoId: string,
    n: number,
    files: (i: number) => Record<string, string>,
    makeCurrent: (i: number) => boolean = () => true,
  ) {
    await store.registerRepo({
      repoId,
      host: 'local',
      gitUrl: `/repos/${repoId}`,
      trackedBranch: 'main',
    });
    for (let i = 1; i <= n; i += 1) {
      const { profile, result } = await scanFiles(repoId, files(i));
      await store.saveVersion(
        { repoId, commitSha: sha(i), stack: profile, result },
        { makeCurrent: makeCurrent(i) },
      );
    }
  }
  const host = (i: number) => mfeHost(['Button', `Extra${String(i)}`]);

  const versionsOf = async (repoId: string) =>
    (
      await db
        .collection(COLLECTIONS.brainVersions)
        .find({ repoId }, { projection: { version: 1 } })
        .sort({ version: 1 })
        .toArray()
    ).map((d) => d.version as number);
  const entryVersionsOf = async (repoId: string) =>
    (
      (await db.collection(COLLECTIONS.brainEntries).distinct('version', { repoId })) as number[]
    ).sort((a, b) => a - b);

  describe('brain versions', () => {
    it('keeps the newest versions of a repo and removes the rest with their batches', async () => {
      await saveVersions('host', 8, host);
      expect(await versionsOf('host')).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      // Each version's names go with it.
      await db.collection(COLLECTIONS.nameIndex).insertMany(
        [1, 2, 3, 4, 5, 6, 7, 8].map((version) => ({
          repoId: 'host',
          version,
          token: 'customerId',
          places: [],
        })),
      );

      const report = await pruneBrainVersions(db, { keep: 3 });
      expect(report).toMatchObject({ dryRun: false, repos: 1, versions: 5 });
      expect(report.entries).toBeGreaterThan(0);
      expect(await versionsOf('host')).toEqual([6, 7, 8]);
      // Nothing of a removed version is left behind, and the kept ones are whole.
      expect(await entryVersionsOf('host')).toEqual([6, 7, 8]);
      expect(
        (
          (await db
            .collection(COLLECTIONS.nameIndex)
            .distinct('version', { repoId: 'host' })) as number[]
        ).sort(),
      ).toEqual([6, 7, 8]);
      expect((await store.currentVersions()).map((v) => [v.repoId, v.version])).toEqual([
        ['host', 8],
      ]);
    });

    it('is a no-op the second time, and when no repo has more than it keeps', async () => {
      await saveVersions('host', 4, host);
      expect(await pruneBrainVersions(db, { keep: 10 })).toMatchObject({ versions: 0, repos: 0 });
      expect(await versionsOf('host')).toEqual([1, 2, 3, 4]);
      await pruneBrainVersions(db, { keep: 2 });
      expect(await pruneBrainVersions(db, { keep: 2 })).toEqual({
        dryRun: false,
        repos: 0,
        versions: 0,
        entries: 0,
      });
    });

    it('reports the same numbers on a dry run and deletes nothing', async () => {
      await saveVersions('host', 6, host);
      const dry = await pruneBrainVersions(db, { keep: 2, dryRun: true });
      expect(await versionsOf('host')).toEqual([1, 2, 3, 4, 5, 6]);
      expect(await entryVersionsOf('host')).toEqual([1, 2, 3, 4, 5, 6]);
      const real = await pruneBrainVersions(db, { keep: 2 });
      expect(dry).toEqual({ ...real, dryRun: true });
    });

    it('never keeps fewer than two, whatever it is asked', async () => {
      await saveVersions('host', 5, host);
      await pruneBrainVersions(db, { keep: 0 });
      expect(await versionsOf('host')).toEqual([4, 5]);
    });

    it('keeps the current version even when newer proposed ones push it out of the window', async () => {
      // Versions 4 to 9 are proposals (a pull request head): version 3 stays the current one.
      await saveVersions('host', 9, host, (i) => i <= 3);
      expect((await store.currentVersion('host'))?.commitSha).toBe(sha(3));
      await pruneBrainVersions(db, { keep: 2 });
      expect(await versionsOf('host')).toEqual([3, 8, 9]);
      expect((await store.currentVersions()).map((v) => v.version)).toEqual([3]);
    });

    it('keeps the versions the reverse index was built from until the index moves on', async () => {
      await saveVersions('host', 1, host);
      await saveVersions('cart', 1, () => mfeRemote('cart', ['Button'], true));
      await store.requestIndexUpdate();
      // Host gets five newer versions that the index has not seen yet.
      for (let i = 2; i <= 6; i += 1) {
        const { profile, result } = await scanFiles('host', host(i));
        await store.saveVersion({ repoId: 'host', commitSha: sha(i), stack: profile, result });
      }
      await pruneBrainVersions(db, { keep: 2 });
      // Version 1 is outside the window but the index (state and buckets) still names it.
      expect(await versionsOf('host')).toEqual([1, 5, 6]);

      await store.requestIndexUpdate();
      await pruneBrainVersions(db, { keep: 2 });
      expect(await versionsOf('host')).toEqual([5, 6]);
    });

    it('also keeps a version only a bucket names, as when the index has drifted', async () => {
      await saveVersions('host', 1, host);
      await saveVersions('cart', 1, () => mfeRemote('cart', ['Button'], true));
      for (let i = 2; i <= 6; i += 1) {
        const { profile, result } = await scanFiles('host', host(i));
        await store.saveVersion({ repoId: 'host', commitSha: sha(i), stack: profile, result });
      }
      await store.requestIndexUpdate();
      // The state now says host 6. One bucket still says host 1 (an update that was never finished).
      await db
        .collection(COLLECTIONS.reverseIndex)
        .updateOne({ consumerRepo: 'cart' }, { $set: { 'builtFromVersions.host': 1 } });
      await pruneBrainVersions(db, { keep: 2 });
      expect(await versionsOf('host')).toEqual([1, 5, 6]);
    });

    it('keeps the versions a stored review run pinned, whatever its status', async () => {
      await saveVersions('host', 6, host);
      await saveVersions('cart', 1, () => mfeRemote('cart', ['Button'], true));
      const run = (pr: number, status: string, version: number) => ({
        repo: 'cart',
        pr,
        headSha: sha(pr),
        status,
        brainVersions: [
          { repoId: 'host', version },
          { repoId: 'cart', version: 1 },
        ],
      });
      await db
        .collection(COLLECTIONS.reviewRuns)
        .insertMany([run(1, 'succeeded', 1), run(2, 'superseded', 2), run(3, 'running', 6)]);
      await pruneBrainVersions(db, { keep: 2 });
      expect(await versionsOf('host')).toEqual([1, 2, 5, 6]);
      expect(await entryVersionsOf('host')).toEqual([1, 2, 5, 6]);

      // Once the run is gone nothing names version 1 or 2 any more.
      await db.collection(COLLECTIONS.reviewRuns).deleteMany({ pr: { $in: [1, 2] } });
      await pruneBrainVersions(db, { keep: 2 });
      expect(await versionsOf('host')).toEqual([5, 6]);
    });

    it('ignores review runs that pinned nothing yet', async () => {
      await saveVersions('host', 5, host);
      await db
        .collection(COLLECTIONS.reviewRuns)
        .insertOne({ repo: 'host', pr: 1, headSha: sha(1), status: 'pending' });
      await pruneBrainVersions(db, { keep: 2 });
      expect(await versionsOf('host')).toEqual([4, 5]);
    });

    it('prunes each repo on its own count', async () => {
      await saveVersions('host', 6, host);
      await saveVersions('cart', 2, (i) => mfeRemote('cart', [`Button${String(i)}`], true));
      await pruneBrainVersions(db, { keep: 3 });
      expect(await versionsOf('host')).toEqual([4, 5, 6]);
      expect(await versionsOf('cart')).toEqual([1, 2]);
    });
  });

  describe('scan records', () => {
    const job = (status: string, sha_: string, updatedAt: Date): Record<string, unknown> => ({
      schemaVersion: 1,
      repoId: 'host',
      sha: sha_,
      type: 'full',
      status,
      attempts: 1,
      createdAt: updatedAt,
      updatedAt,
    });

    async function seed() {
      await db.collection(COLLECTIONS.scanJobs).insertMany([
        job('succeeded', sha(1), ago(45)), // old success: goes
        job('succeeded', sha(2), ago(10)), // recent success: stays
        job('dead', sha(3), ago(100)), // dead for long: goes
        job('dead', sha(4), ago(60)), // dead, still on show: stays
        job('queued', sha(5), ago(400)), // never touched, however old
        job('running', sha(6), ago(400)),
      ]);
    }
    const left = async () =>
      (await db.collection(COLLECTIONS.scanJobs).find().sort({ sha: 1 }).toArray()).map(
        (d) => d.status as string,
      );

    it('removes old succeeded records and older dead ones, and never queued or running ones', async () => {
      await seed();
      const jobs = new ScanJobs(db);
      expect(await jobs.prune({ succeededBefore: ago(30), deadBefore: ago(90) })).toEqual({
        succeeded: 1,
        dead: 1,
      });
      expect(await left()).toEqual(['succeeded', 'dead', 'queued', 'running']);
      expect(await jobs.prune({ succeededBefore: ago(30), deadBefore: ago(90) })).toEqual({
        succeeded: 0,
        dead: 0,
      });
    });

    it('counts and removes nothing on a dry run', async () => {
      await seed();
      const jobs = new ScanJobs(db);
      expect(
        await jobs.prune({ succeededBefore: ago(30), deadBefore: ago(90), dryRun: true }),
      ).toEqual({ succeeded: 1, dead: 1 });
      expect(await left()).toHaveLength(6);
    });
  });

  describe('the nightly step', () => {
    it('applies the policy to both and reports what it removed', async () => {
      await saveVersions('host', 5, host);
      await db.collection(COLLECTIONS.scanJobs).insertOne({
        schemaVersion: 1,
        repoId: 'host',
        sha: sha(1),
        type: 'full',
        status: 'succeeded',
        attempts: 1,
        createdAt: ago(40),
        updatedAt: ago(40),
      });
      const report = await applyRetention({
        db,
        jobs: new ScanJobs(db),
        policy: { brainVersions: 2, scanJobsDays: 30, deadScanJobsDays: 90, deletedRepoDays: 15 },
        logger: createLogger('silent'),
        now: () => NOW,
      });
      expect(report.versions).toMatchObject({ versions: 3, repos: 1, dryRun: false });
      expect(report.scanJobs).toEqual({ succeeded: 1, dead: 0 });
      expect(report.repos).toEqual({ purged: [], busy: [] });
      expect(await versionsOf('host')).toEqual([4, 5]);
    });
  });
});
