import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore, type SaveVersionInput } from '../../src/brain/store.js';
import { BATCH_BYTES, VersionStorage } from '../../src/brain/version-storage.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

// A brain is a header in `brain_versions` plus batches in `brain_entries`, so its size is not
// limited by one MongoDB document. Real replica set, as in production.
describe('brain versions as header and entries', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let host: SaveVersionInput;
  let cart: SaveVersionInput;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
    const input = async (
      repoId: string,
      files: Record<string, string>,
      commitSha: string,
    ): Promise<SaveVersionInput> => {
      const { profile, result } = await scanFiles(repoId, files);
      return {
        repoId,
        commitSha,
        stack: profile,
        result,
        scannedAt: new Date('2026-10-31T09:00:00Z'),
      };
    };
    host = await input('host', mfeHost(['Button', 'Card'], ['cart']), 'a1');
    cart = await input('cart', mfeRemote('cart', ['Button', 'Card'], true), 'c1');
    // Something in every section, including the one that is usually empty.
    host.result = { ...host.result, problems: [{ path: 'src/a.js', message: 'unreadable' }] };
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('entries');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
  });

  const count = (collection: string, filter = {}) =>
    db.collection(collection).countDocuments(filter);

  /** A host whose exposes are `n` contracts of about `bytes` each. */
  function bulky(n: number, bytes: number): SaveVersionInput {
    const [first] = host.result.exposes;
    if (first === undefined) throw new Error('fixture exposes nothing');
    const exposes = Array.from({ length: n }, (_, i) => ({
      ...first,
      name: `Big${String(i)}`,
      contractId: `host:component:./ui#Big${String(i)}`,
      signature: { blob: String.fromCharCode(97 + (i % 26)).repeat(bytes) },
    }));
    return { ...host, result: { ...host.result, exposes } };
  }

  describe('splitting', () => {
    const split = (bytes: number, input = host) =>
      new VersionStorage(db, bytes).split({
        exposes: input.result.exposes,
        consumes: input.result.consumes,
        problems: input.result.problems,
      });

    it('keeps the order, numbers the batches per section, and keeps each batch near its size', () => {
      const input = bulky(10, 1_000);
      const batches = split(3_500, input).filter((b) => b.section === 'exposes');
      expect(batches.map((b) => b.seq)).toEqual(batches.map((_, i) => i));
      expect(batches.length).toBeGreaterThan(2);
      expect(batches.flatMap((b) => b.items)).toEqual(input.result.exposes);
      for (const b of batches) expect(b.items.length).toBeLessThanOrEqual(3);
    });

    it('makes no batch for an empty section, and one for a small brain', () => {
      const batches = split(BATCH_BYTES);
      expect(batches.map((b) => [b.section, b.seq])).toEqual(
        ['exposes', 'consumes', 'problems']
          .filter((s) => s !== 'consumes' || host.result.consumes.length > 0)
          .map((s) => [s, 0]),
      );
    });

    it('puts an item larger than a batch alone in its own batch', () => {
      const input = bulky(3, 5_000);
      expect(split(1_000, input).filter((b) => b.section === 'exposes')).toHaveLength(3);
    });
  });

  it('reads a version back the same whatever the batch size', async () => {
    const small = await BrainStore.open(client.db(`${db.databaseName}-small`), {
      entryBatchBytes: 300,
    });
    const big = await BrainStore.open(client.db(`${db.databaseName}-big`));
    for (const s of [small, big]) {
      await s.saveVersion(host);
      await s.saveVersion(cart);
    }
    const smallDb = client.db(`${db.databaseName}-small`);
    expect(await smallDb.collection(COLLECTIONS.brainEntries).countDocuments()).toBeGreaterThan(6);
    expect(await small.getVersion('host', 1)).toEqual(await big.getVersion('host', 1));
    expect(await small.currentVersions()).toEqual(await big.currentVersions());
    expect((await big.getVersion('host', 1))?.problems).toEqual(host.result.problems);
  });

  it('stores a brain over 16 MB, which one document could not hold', async () => {
    const input = bulky(24, 1024 * 1024);
    expect(await store.saveVersion(input)).toEqual({ version: 1, created: true });

    const stored = await store.currentVersion('host');
    expect(stored?.exposes.map((e) => e.name)).toEqual(input.result.exposes.map((e) => e.name));
    expect(stored?.exposes.every((e) => JSON.stringify(e.signature).length > 1024 * 1024)).toBe(
      true,
    );
    // The header stays small however large the brain is, and the entries are several documents.
    const header = await db.collection(COLLECTIONS.brainVersions).findOne({ repoId: 'host' });
    expect(JSON.stringify(header).length).toBeLessThan(20_000);
    expect(await count(COLLECTIONS.brainEntries)).toBeGreaterThan(5);
    // Saving it again is still a no-op.
    expect(await store.saveVersion(input)).toEqual({ version: 1, created: false });
  }, 60_000);

  it('refuses one contract too large for any document, naming it, and writes nothing', async () => {
    const [first] = host.result.exposes;
    if (first === undefined) throw new Error('fixture exposes nothing');
    const huge = { ...first, signature: { blob: 'x'.repeat(17 * 1024 * 1024) } };
    await expect(
      store.saveVersion({ ...host, result: { ...host.result, exposes: [first, huge] } }),
    ).rejects.toMatchObject({
      code: 'BRAIN_TOO_LARGE',
      message: expect.stringContaining(first.contractId) as unknown,
    });
    expect(await count(COLLECTIONS.brainVersions)).toBe(0);
    expect(await count(COLLECTIONS.brainEntries)).toBe(0);
  });

  describe('a save that does not finish', () => {
    it('leaves nothing readable, and the next save works', async () => {
      await expect(
        store.saveVersion(host, {
          beforeHeader: () => Promise.reject(new Error('worker died')),
        }),
      ).rejects.toThrow('worker died');
      expect(await store.latestVersion('host')).toBeUndefined();
      expect(await store.currentVersion('host')).toBeUndefined();
      expect(await count(COLLECTIONS.brainEntries)).toBe(0);

      expect(await store.saveVersion(host)).toEqual({ version: 1, created: true });
      expect((await store.currentVersion('host'))?.exposes).toHaveLength(
        host.result.exposes.length,
      );
    });

    it('is cleaned up by the next save when the crash left batches behind', async () => {
      // What a worker killed between its batches and its header leaves.
      await db.collection(COLLECTIONS.brainEntries).insertOne({
        schemaVersion: 1,
        repoId: 'host',
        version: 1,
        writeId: 'killed-worker',
        section: 'exposes',
        seq: 0,
        items: [],
      });
      expect(await store.latestVersion('host')).toBeUndefined();

      await store.saveVersion(host);
      expect(await count(COLLECTIONS.brainEntries, { writeId: 'killed-worker' })).toBe(0);
      expect((await store.currentVersion('host'))?.exposes).toHaveLength(
        host.result.exposes.length,
      );
    });
  });

  describe('a damaged version', () => {
    it('is reported, never returned short', async () => {
      await store.saveVersion(bulky(6, 2_000));
      const small = await BrainStore.open(db, { entryBatchBytes: 3_000 });
      await small.saveVersion({ ...host, commitSha: 'a2' });
      const entries = db.collection(COLLECTIONS.brainEntries);
      const second = await entries.findOne({ repoId: 'host', version: 2, section: 'exposes' });
      await entries.deleteOne({ _id: second?._id });
      await expect(store.getVersion('host', 2)).rejects.toMatchObject({
        code: 'BRAIN_VERSION_INCOMPLETE',
      });
      // Version 2 is current, so every reader of the brain hears about it too.
      await expect(store.currentVersions()).rejects.toMatchObject({
        code: 'BRAIN_VERSION_INCOMPLETE',
      });
    });

    it('is noticed when an item is missing from a batch', async () => {
      await store.saveVersion(host);
      await db
        .collection(COLLECTIONS.brainEntries)
        .updateOne({ repoId: 'host', section: 'exposes', seq: 0 }, { $pop: { items: 1 } });
      await expect(store.latestVersion('host')).rejects.toMatchObject({
        code: 'BRAIN_VERSION_INCOMPLETE',
        message: expect.stringContaining('items') as unknown,
      });
    });

    it('is not mistaken for the same scan saved again: a repeat writes a sound version', async () => {
      await store.saveVersion(host);
      await db
        .collection(COLLECTIONS.brainEntries)
        .deleteOne({ repoId: 'host', section: 'exposes' });

      expect(await store.saveVersion(host)).toEqual({ version: 2, created: true });
      expect((await store.latestVersion('host'))?.exposes).toHaveLength(host.result.exposes.length);
    });
  });

  it('ignores batches of a write that its header does not name', async () => {
    await store.saveVersion(host);
    // A stalled writer's batches landing after the version was committed: nothing removes them
    // until the next save, so reads must not pick them up.
    const [item] = host.result.exposes;
    await db.collection(COLLECTIONS.brainEntries).insertMany([
      {
        schemaVersion: 1,
        repoId: 'host',
        version: 1,
        writeId: 'late',
        section: 'exposes',
        seq: 0,
        items: [item],
      },
      {
        schemaVersion: 1,
        repoId: 'host',
        version: 1,
        writeId: 'late',
        section: 'exposes',
        seq: 1,
        items: [item],
      },
    ]);
    const stored = await store.getVersion('host', 1);
    expect(stored?.exposes).toHaveLength(host.result.exposes.length);
    expect((await store.currentVersions()).flatMap((v) => v.exposes)).toHaveLength(
      host.result.exposes.length,
    );
  });

  it('reports a batch the header does not count', async () => {
    await store.saveVersion(host);
    const entry = await db.collection(COLLECTIONS.brainEntries).findOne({ repoId: 'host' });
    await db
      .collection(COLLECTIONS.brainEntries)
      .insertOne({ ...entry, _id: undefined, section: 'problems', seq: 7, items: [] });
    await expect(store.latestVersion('host')).rejects.toMatchObject({
      code: 'BRAIN_VERSION_INCOMPLETE',
    });
  });

  it('keeps a stale writer out of a version another writer committed', async () => {
    // Writer A stalls with its batches stored; its lock expires and B saves the same version
    // number; A then wakes. Their batches must never mix, whichever header got there first.
    const other = {
      ...host,
      commitSha: 'b1',
      result: { ...host.result, exposes: host.result.exposes.slice(0, 1) },
    };
    let wake = (): void => undefined;
    const gate = new Promise<void>((resolve) => (wake = resolve));
    let stored = (): void => undefined;
    const reached = new Promise<void>((resolve) => (stored = resolve));

    const stale = store.updateBrain('host', { targetSha: 'a1', now: () => new Date(0) }, (writer) =>
      writer.saveVersion(host, {
        beforeHeader: async () => {
          stored();
          await gate;
        },
      }),
    );
    // Not awaited yet: A is parked at its header, which fails once the lock has been taken over.
    const outcome = stale.then(
      () => 'saved',
      (error: unknown) => (error as { code?: string }).code,
    );
    await reached;

    expect(await store.saveVersion(other)).toEqual({ version: 1, created: true });
    wake();
    expect(await outcome).toBe('BRAIN_LOCK_LOST');

    // B's version is current and holds exactly B's contracts.
    const current = await store.currentVersion('host');
    expect(current?.commitSha).toBe('b1');
    expect(current?.exposes).toHaveLength(1);
    // A's work was stored whole as the next version, and was never made current.
    const second = await store.getVersion('host', 2);
    expect(second?.commitSha).toBe('a1');
    expect(second?.exposes).toHaveLength(host.result.exposes.length);
    expect((await store.getBrain('host'))?.currentVersion).toBe(1);
    // Nothing of either writer is left over in the other's version.
    for (const version of [1, 2]) {
      const writeIds = await db
        .collection(COLLECTIONS.brainEntries)
        .distinct('writeId', { repoId: 'host', version });
      expect(writeIds).toHaveLength(1);
    }
  });

  it('reads many versions at once, past the size of one query', async () => {
    const repos = Array.from({ length: 105 }, (_, i) => `repo-${String(i).padStart(3, '0')}`);
    for (const repoId of repos) await store.saveVersion({ ...cart, repoId });
    const versions = await store.currentVersions();
    expect(versions.map((v) => v.repoId)).toEqual(repos);
    for (const v of versions) expect(v.exposes).toHaveLength(cart.result.exposes.length);
  }, 120_000);
});
