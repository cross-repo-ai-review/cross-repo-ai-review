import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { BrainStore } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { ScanJobs } from '../../src/jobs/scan-jobs.js';
import { createConsumersService } from '../../src/services/consumers.js';
import { Findings } from '../../src/review/findings-store.js';
import { ReviewRuns } from '../../src/review/runs.js';
import { createHubService } from '../../src/services/hub.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

// Answers about the whole set must not read whole brains.
// Each test removes the stored entries an answer should not need, and checks that it still works
// while a reader that does need them notices.
describe('answers read only what they need', () => {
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
    db = client.db('partial');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    // host declares cart (tracked) and account (not tracked); cart uses host.
    for (const [repoId, files] of [
      ['host', mfeHost(['Button'], ['cart', 'account'])],
      ['cart', mfeRemote('cart', ['Button'], true)],
    ] as const) {
      const { profile, result } = await scanFiles(repoId, files);
      await store.registerRepo({
        repoId,
        host: 'local',
        gitUrl: `/repos/${repoId}`,
        trackedBranch: 'main',
      });
      await store.saveVersion({ repoId, commitSha: 'a1', stack: profile, result });
    }
    await store.requestIndexUpdate();
  });

  const drop = (filter: object) => db.collection(COLLECTIONS.brainEntries).deleteMany(filter);

  it('headers are enough to say who is tracked and how much was read', async () => {
    await drop({});
    expect((await store.currentHeaders()).map((h) => h.repoId)).toEqual(['cart', 'host']);
    // Reading the whole brains notices that the entries are gone.
    await expect(store.currentVersions()).rejects.toMatchObject({
      code: 'BRAIN_VERSION_INCOMPLETE',
    });
  });

  it('reads one section of a brain without the others', async () => {
    await drop({ section: { $in: ['consumes', 'problems'] } });
    const exposes = await store.currentSections(['exposes']);
    expect(exposes.map((e) => e.header.repoId)).toEqual(['cart', 'host']);
    expect(exposes.every((e) => e.content.exposes.length > 0)).toBe(true);
    await expect(store.currentSections(['consumes'])).rejects.toMatchObject({
      code: 'BRAIN_VERSION_INCOMPLETE',
    });
    // Asking for some repos reads only theirs.
    expect(
      (await store.currentSections(['exposes'], ['cart'])).map((e) => e.header.repoId),
    ).toEqual(['cart']);
  });

  it('who uses a contract is answered without the consumes of any repo', async () => {
    await drop({ section: { $in: ['consumes', 'problems'] } });
    const consumers = createConsumersService(() => Promise.resolve(store));
    const page = await consumers.find({ contractId: 'host:component:./ui#Button', limit: 10 });
    expect(page.consumers.map((c) => c.repo)).toEqual(['cart']);
    // Coverage comes from headers and the index's link reports, not from linking the brains.
    expect(page.coverage.trackedRepos).toEqual(['cart', 'host']);
    expect(page.coverage.unresolvedRemotes).toEqual([
      { container: 'account', declaredBy: ['host'] },
    ]);
  });

  it('suggestions read only the consumes of repos that have unresolved remotes', async () => {
    const hub = createHubService({
      store: () => Promise.resolve(store),
      jobs: new ScanJobs(db),
      audit: new AuditLog(db),
      reviews: new ReviewRuns(db),
      findings: new Findings(db),
    });
    // cart declares no unresolved remote, so its entries are never needed.
    await drop({ repoId: 'cart' });
    const { items } = await hub.suggestRepos({ limit: 10 });
    expect(items.map((s) => s.container)).toEqual(['account']);
    expect(items[0]?.declaredBy.map((d) => d.repoId)).toEqual(['host']);
  });
});
