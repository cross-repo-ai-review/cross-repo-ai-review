import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore, type SaveVersionInput } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { emptyDatabase } from '../helpers/mongo.js';
import { mfeHost, scanFiles } from '../helpers/scan.js';

// Push order (architecture: Brain lock and versioning): a late or retried scan of an older commit
// never takes the brain back, and a commit is never stored twice with the same content.
describe('brain versions in push order', () => {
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
    db = client.db('push-order');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
  });

  const at = (minute: number) => new Date(Date.UTC(2026, 10, 26, 12, minute));
  /** A commit of the host, with `components` (each commit different), asked for at `minute`. */
  async function commit(
    sha: string,
    components: string[],
    minute?: number,
  ): Promise<SaveVersionInput> {
    const { profile, result } = await scanFiles('host', mfeHost(components));
    return {
      repoId: 'host',
      commitSha: sha,
      stack: profile,
      result,
      ...(minute === undefined ? {} : { requestedAt: at(minute) }),
    };
  }
  const state = async () => {
    const brain = await store.getBrain('host');
    const versions = await db
      .collection(COLLECTIONS.brainVersions)
      .find({ repoId: 'host' }, { projection: { version: 1, commitSha: 1 } })
      .sort({ version: 1 })
      .toArray();
    return {
      current: brain?.commitSha,
      versions: versions.map((v) => `${String(v['version'])}:${String(v['commitSha'])}`),
    };
  };

  it('does not take the brain back when the scan of an older commit is retried', async () => {
    await store.saveVersion(await commit('s1', ['Button'], 1));
    await store.saveVersion(await commit('s2', ['Button', 'Card'], 2));
    // The worker that stored s1 died before it said so, and its job runs again.
    const again = await store.saveVersion(await commit('s1', ['Button'], 1));
    expect(again).toEqual({ version: 2, created: false, superseded: true });
    expect(await state()).toEqual({ current: 's2', versions: ['1:s1', '2:s2'] });
    // The lock is handed back: the next push is stored at once.
    expect((await store.getBrain('host'))?.lockOwner).toBeNull();
    await store.saveVersion(await commit('s3', ['Tabs'], 3));
    expect((await state()).current).toBe('s3');
  });

  it('does not store an older commit whose scan finishes after a newer one', async () => {
    await store.saveVersion(await commit('s2', ['Button', 'Card'], 2));
    const late = await store.saveVersion(await commit('s1', ['Button'], 1));
    expect(late).toMatchObject({ created: false, superseded: true });
    expect(await state()).toEqual({ current: 's2', versions: ['1:s2'] });
    // A commit pushed after both is stored and made current as usual.
    await store.saveVersion(await commit('s3', ['Card'], 3));
    expect(await state()).toEqual({ current: 's3', versions: ['1:s2', '2:s3'] });
  });

  it('stores the same commit again only when its content changed, such as after an extractor upgrade', async () => {
    await store.saveVersion(await commit('s1', ['Button'], 1));
    await store.saveVersion(await commit('s2', ['Card'], 2));
    // A forced rescan of the current commit with the same result: the version it has is used again.
    expect(await store.saveVersion(await commit('s2', ['Card'], 2))).toEqual({
      version: 2,
      created: false,
    });
    // The same commit read differently (here: other components) is a new version, still current.
    await store.saveVersion(await commit('s2', ['Card', 'Tabs'], 2));
    expect(await state()).toEqual({ current: 's2', versions: ['1:s1', '2:s2', '3:s2'] });
  });

  it('never supersedes a scan of the current commit itself, whenever it was asked for', async () => {
    // The incremental scan of s2 was asked for at minute 5; its full scan, asked for at minute 3,
    // finishes later and reads more. It is the same commit, so it is not older than the current one.
    await store.saveVersion(await commit('s2', ['Card'], 5));
    const full = await store.saveVersion(await commit('s2', ['Card', 'Tabs'], 3));
    expect(full).toEqual({ version: 2, created: true });
    expect(await state()).toEqual({ current: 's2', versions: ['1:s2', '2:s2'] });
  });

  it('never stores a commit twice with the same content, also without push order', async () => {
    await store.saveVersion(await commit('s1', ['Button']));
    await store.saveVersion(await commit('s2', ['Card']));
    // `scan:local` of an older commit: no order is known, so it is made current, from the version it has.
    expect(await store.saveVersion(await commit('s1', ['Button']))).toEqual({
      version: 1,
      created: false,
    });
    expect(await state()).toEqual({ current: 's1', versions: ['1:s1', '2:s2'] });
  });

  it('keeps when each commit was asked for on its version', async () => {
    await store.saveVersion(await commit('s1', ['Button'], 7));
    expect((await store.currentVersion('host'))?.requestedAt).toEqual(at(7));
  });
});
