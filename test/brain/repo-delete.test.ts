import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RepoDeletedError, RepoExistsError } from '../../src/brain/errors.js';
import { purgeExpiredRepos } from '../../src/brain/purge.js';
import { BrainStore, type SaveVersionInput } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createImpactService } from '../../src/services/impact.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

// A deleted repo is kept but left out of every read, and the index stops linking it.

const DAY = 86_400_000;
const SHA = 'a'.repeat(40);

describe('deleting a repo', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let host: SaveVersionInput;
  let cart: SaveVersionInput;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
    db = client.db('repo-delete');
    const input = async (
      repoId: string,
      files: Record<string, string>,
    ): Promise<SaveVersionInput> => {
      const { profile, result } = await scanFiles(repoId, files);
      return { repoId, commitSha: 'main', stack: profile, result };
    };
    host = await input('host', mfeHost(['Button'], ['cart']));
    cart = await input('cart', mfeRemote('cart', ['Button'], true));
  }, 120_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    for (const repoId of ['host', 'cart'])
      await store.registerRepo({
        repoId,
        host: 'github',
        gitUrl: `https://github.com/acme/${repoId}`,
        trackedBranch: 'main',
      });
    await store.saveVersion(host);
    await store.saveVersion(cart);
    await store.requestIndexUpdate();
  });

  const indexed = () => db.collection(COLLECTIONS.reverseIndex).countDocuments();

  it('says which repos use the repo and which it uses', async () => {
    expect((await store.linkedRepos('host')).usedBy).toEqual([{ repoId: 'cart', contracts: 2 }]);
    expect((await store.linkedRepos('cart')).uses).toEqual([{ repoId: 'host', contracts: 2 }]);
  });

  it('hides the repo from every read and from the index', async () => {
    expect(await indexed()).toBeGreaterThan(0);
    const deleted = await store.softDeleteRepo('host');
    expect(deleted?.deletedAt).toBeInstanceOf(Date);
    await store.requestIndexUpdate();

    expect(await store.getRepo('host')).toBeUndefined();
    expect((await store.getRepo('host', { includeDeleted: true }))?.repoId).toBe('host');
    expect((await store.listRepos('github')).map((r) => r.repoId)).toEqual(['cart']);
    expect((await store.reposPage({ limit: 10 })).map((r) => r.repoId)).toEqual(['cart']);
    expect((await store.reposQuery({ limit: 10, offset: 0 })).map((r) => r.repoId)).toEqual([
      'cart',
    ]);
    expect(await store.countRepos()).toBe(1);
    expect(
      (await store.reposQuery({ limit: 10, offset: 0, deleted: true })).map((r) => r.repoId),
    ).toEqual(['host']);
    expect(await store.countRepos(undefined, true)).toBe(1);
    expect((await store.currentHeaders()).map((h) => h.repoId)).toEqual(['cart']);
    expect(await indexed()).toBe(0);
    expect(await store.updateRepo('host', { enabled: false })).toBeUndefined();
    expect(await store.softDeleteRepo('host')).toBeUndefined();
  });

  it('answers no impact for a deleted repo, and again once it is restored', async () => {
    const impact = createImpactService(() => Promise.resolve(store));
    await store.saveVersion({ ...host, commitSha: 'next' });
    await store.softDeleteRepo('host');
    await expect(impact.find({ repoId: 'host' })).rejects.toMatchObject({ status: 404 });
    await store.restoreRepo('host');
    await store.requestIndexUpdate();
    await expect(impact.find({ repoId: 'host' })).resolves.toMatchObject({ repoId: 'host' });
  });

  it('restores the repo with its brain and links it again', async () => {
    await store.softDeleteRepo('host');
    await store.requestIndexUpdate();
    const restored = await store.restoreRepo('host');
    expect(restored?.deletedAt).toBeUndefined();
    await store.requestIndexUpdate();
    expect((await store.getRepo('host'))?.repoId).toBe('host');
    expect((await store.currentHeaders()).map((h) => h.repoId)).toEqual(['cart', 'host']);
    expect(await indexed()).toBeGreaterThan(0);
    expect(await store.restoreRepo('host')).toBeUndefined();
  });

  it('refuses to register the same id again while it waits', async () => {
    await store.softDeleteRepo('host');
    const again = {
      repoId: 'host',
      host: 'github',
      gitUrl: 'https://github.com/acme/host',
      trackedBranch: 'main',
    };
    await expect(store.createRepo(again)).rejects.toBeInstanceOf(RepoDeletedError);
    await expect(store.registerRepo(again)).rejects.toBeInstanceOf(RepoDeletedError);
    await store.restoreRepo('host');
    await expect(store.createRepo(again)).rejects.toBeInstanceOf(RepoExistsError);
  });

  it('removes a deleted repo for good, and only a deleted one', async () => {
    expect(await store.purgeRepo('host')).toBe(false);
    expect(await store.getRepo('host')).toBeDefined();
    await db
      .collection(COLLECTIONS.nameIndex)
      .insertOne({ repoId: 'host', version: 1, token: 'customerId', places: [] });
    await store.softDeleteRepo('host');
    expect(await store.purgeRepo('host')).toBe(true);
    expect(await db.collection(COLLECTIONS.nameIndex).countDocuments({ repoId: 'host' })).toBe(0);
    for (const name of [COLLECTIONS.repos, COLLECTIONS.brains, COLLECTIONS.brainVersions])
      expect(await db.collection(name).countDocuments({ repoId: 'host' })).toBe(0);
    expect(await db.collection(COLLECTIONS.brainEntries).countDocuments({ repoId: 'host' })).toBe(
      0,
    );
    expect(await db.collection(COLLECTIONS.brains).countDocuments({ repoId: 'cart' })).toBe(1);
  });

  describe('the nightly clean-up', () => {
    it('removes repos deleted longer ago than the time kept, and waits for a running scan', async () => {
      const now = new Date();
      await store.softDeleteRepo('host', new Date(now.getTime() - 20 * DAY));
      await store.softDeleteRepo('cart', new Date(now.getTime() - 20 * DAY));
      await db.collection(COLLECTIONS.scanJobs).insertOne({
        schemaVersion: 1,
        repoId: 'cart',
        sha: SHA,
        type: 'full',
        status: 'running',
        attempts: 1,
        createdAt: now,
        updatedAt: now,
      });
      const before = new Date(now.getTime() - 15 * DAY);
      expect(await purgeExpiredRepos(db, before, { dryRun: true })).toEqual({
        purged: ['host'],
        busy: ['cart'],
      });
      expect(await store.getRepo('host', { includeDeleted: true })).toBeDefined();
      await purgeExpiredRepos(db, before);
      expect(await store.getRepo('host', { includeDeleted: true })).toBeUndefined();
      expect(await store.getRepo('cart', { includeDeleted: true })).toBeDefined();
    });

    it('keeps a repo deleted more recently than the time kept', async () => {
      await store.softDeleteRepo('host', new Date(Date.now() - 2 * DAY));
      const report = await purgeExpiredRepos(db, new Date(Date.now() - 15 * DAY));
      expect(report).toEqual({ purged: [], busy: [] });
    });
  });
});
