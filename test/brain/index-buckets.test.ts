import { BSON, type Db, type MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { reverseIndexDocSchema } from '../../src/brain/documents.js';
import { assembleEntries } from '../../src/brain/index-entries.js';
import { BrainStore, type SaveVersionInput } from '../../src/brain/store.js';
import { COLLECTIONS, MAX_DOCUMENT_BYTES } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { MIGRATIONS } from '../../src/db/migrations/index.js';
import { reverseIndexBuckets } from '../../src/db/migrations/0004-reverse-index-buckets.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

// "Who uses me" is stored as one bucket per contract and consumer repo, so a contract used by
// many repos never needs one huge document, and a repo changing rewrites only its own buckets.
const BUTTON = 'host:component:./ui#Button';

describe('reverse index buckets', () => {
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
    ): Promise<SaveVersionInput> => {
      const { profile, result } = await scanFiles(repoId, files);
      return { repoId, commitSha: 'main', stack: profile, result };
    };
    host = await input('host', mfeHost(['Button', 'Card'], ['cart']));
    cart = await input('cart', mfeRemote('cart', ['Button', 'Card'], true));
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('buckets');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
  });

  /** A copy of the cart as another repo; it uses the same host contracts. */
  const copyOfCart = (repoId: string, extra: Partial<SaveVersionInput> = {}): SaveVersionInput => ({
    ...cart,
    repoId,
    ...extra,
  });
  /** The cart with every use carrying `bytes` of detail, like a component used in a thousand places. */
  function heavy(repoId: string, bytes: number): SaveVersionInput {
    const consumes = cart.result.consumes.map((c) => ({
      ...c,
      usages: c.usages.map((u) => ({
        ...u,
        // The linker reads `details`, so what is there stays and the bulk is added beside it.
        details: { ...(u.details as Record<string, unknown> | undefined), blob: 'x'.repeat(bytes) },
      })),
    }));
    return copyOfCart(repoId, { result: { ...cart.result, consumes } });
  }
  const buckets = async (filter = {}) =>
    (
      await db
        .collection(COLLECTIONS.reverseIndex)
        .find(filter)
        .sort({ contractId: 1, consumerRepo: 1 })
        .toArray()
    ).map((d) => reverseIndexDocSchema.parse(d));

  it('stores one bucket per contract and consumer repo, holding only that repo’s uses', async () => {
    for (const input of [host, cart, copyOfCart('cart-b')]) await store.saveVersion(input);
    await store.requestIndexUpdate();

    const all = await buckets();
    const keys = all.map((b) => `${b.contractId} ${b.consumerRepo}`);
    expect(new Set(keys).size).toBe(keys.length);
    const button = all.filter((b) => b.contractId === BUTTON);
    expect(button.map((b) => b.consumerRepo)).toEqual(['cart', 'cart-b']);
    for (const b of all) {
      expect(b.consumers.every((c) => c.repo === b.consumerRepo)).toBe(true);
      // A bucket depends on its provider and its consumer, and on no other repo.
      expect(Object.keys(b.builtFromVersions).sort()).toEqual(
        [...new Set([b.providerRepo, b.consumerRepo])].sort(),
      );
    }
  });

  it('gives readers the contract’s consumers from every bucket, in order, with all versions', async () => {
    for (const input of [host, cart, copyOfCart('cart-b')]) await store.saveVersion(input);
    await store.requestIndexUpdate();

    const entry = await store.consumersOf(BUTTON);
    const stored = (await buckets({ contractId: BUTTON })).flatMap((b) => b.consumers);
    expect(entry?.consumers).toEqual(stored);
    expect(entry?.consumers.map((c) => c.repo)).toEqual(
      [...(entry?.consumers ?? [])].map((c) => c.repo).sort(),
    );
    expect(entry?.builtFromVersions).toEqual({ cart: 1, 'cart-b': 1, host: 1 });
    expect(entry).toMatchObject({ providerRepo: 'host', providerVersion: 1, kind: 'component' });
    expect(await store.consumersOf('host:component:./ui#Nothing')).toBeUndefined();

    const provided = await store.consumersOfProvider('host');
    expect(provided.map((e) => e.contractId)).toEqual([
      ...new Set((await buckets()).map((b) => b.contractId)),
    ]);
    expect(await store.consumerReposOf('host')).toEqual(['cart', 'cart-b']);
  });

  it('stores the uses of a contract that no one document could hold', async () => {
    await store.saveVersion(host);
    const repos = Array.from({ length: 20 }, (_, i) => `consumer-${String(i).padStart(2, '0')}`);
    for (const repoId of repos) await store.saveVersion(heavy(repoId, 600 * 1024));
    await store.requestIndexUpdate();

    // The premise: put together, the contract's consumers are over the limit...
    const entry = await store.consumersOf(BUTTON);
    expect(entry?.consumers.map((c) => c.repo)).toEqual(expect.arrayContaining(repos) as unknown);
    expect(BSON.calculateObjectSize({ ...entry })).toBeGreaterThan(MAX_DOCUMENT_BYTES);
    // ...so it is only possible because each repo's uses are a document of their own.
    const button = await buckets({ contractId: BUTTON });
    expect(button).toHaveLength(20);
    for (const b of button)
      expect(BSON.calculateObjectSize({ ...b })).toBeLessThan(MAX_DOCUMENT_BYTES / 4);
  }, 120_000);

  it('rewrites only the buckets of the repo that changed', async () => {
    for (const input of [host, cart, copyOfCart('cart-b'), copyOfCart('cart-c')])
      await store.saveVersion(input);
    await store.requestIndexUpdate();
    const before = await buckets();

    await store.saveVersion(copyOfCart('cart-b', { commitSha: 'next' }));
    const result = await store.requestIndexUpdate();
    const after = await buckets();

    const own = before.filter((b) => b.consumerRepo === 'cart-b').length;
    expect(own).toBeGreaterThan(0);
    expect(result.written).toEqual({
      upserted: own,
      deleted: 0,
      unchanged: before.length - own,
    });
    for (const b of before.filter((x) => x.consumerRepo !== 'cart-b'))
      expect(after).toContainEqual(b);
    expect(
      after
        .filter((b) => b.consumerRepo === 'cart-b')
        .every((b) => b.builtFromVersions['cart-b'] === 2),
    ).toBe(true);
  });

  it('removes the bucket of a repo that stops using a contract, and only that one', async () => {
    for (const input of [host, cart, copyOfCart('cart-b')]) await store.saveVersion(input);
    await store.requestIndexUpdate();
    const before = await buckets();

    await store.saveVersion(copyOfCart('cart-b', { result: { ...cart.result, consumes: [] } }));
    const result = await store.requestIndexUpdate();

    const gone = before.filter((b) => b.consumerRepo === 'cart-b').length;
    expect(result.written).toMatchObject({ deleted: gone, upserted: 0 });
    expect((await buckets()).map((b) => b.consumerRepo)).not.toContain('cart-b');
    expect((await store.consumersOf(BUTTON))?.consumers.map((c) => c.repo)).not.toContain('cart-b');
  });

  describe('reading while an update commits', () => {
    it('sees the buckets of one moment, never some from before and some after', async () => {
      const reads: string[] = [];
      let moved = false;
      const writer = await BrainStore.open(db);
      const reader = await BrainStore.open(db, {
        // Two buckets per batch, so the read of a four-bucket contract spans batches.
        indexReadBatchSize: 2,
        betweenIndexReadBatches: async () => {
          if (moved) return;
          moved = true;
          // The provider changes and the index commits while the read is half done.
          await writer.saveVersion({
            ...host,
            commitSha: 'h2',
            result: { ...host.result, problems: [{ path: 'a.js', message: 'moved' }] },
          });
          await writer.requestIndexUpdate();
          reads.push('committed');
        },
      });
      for (const input of [
        host,
        cart,
        copyOfCart('cart-b'),
        copyOfCart('cart-c'),
        copyOfCart('cart-d'),
      ])
        await writer.saveVersion(input);
      await writer.requestIndexUpdate();

      const during = await reader.consumersOf(BUTTON);
      expect(reads).toEqual(['committed']);
      // The read began before the commit, so all of it is from before.
      expect(during?.providerVersion).toBe(1);
      expect(during?.consumers.map((c) => c.repo)).toContain('cart-d');
      expect(during?.builtFromVersions.host).toBe(1);
      // A read after the commit is all from after.
      expect((await reader.consumersOf(BUTTON))?.providerVersion).toBe(2);
    }, 60_000);
  });

  describe('damaged buckets', () => {
    it('are not answered from when they disagree about the provider', async () => {
      for (const input of [host, cart, copyOfCart('cart-b')]) await store.saveVersion(input);
      await store.requestIndexUpdate();
      await db
        .collection(COLLECTIONS.reverseIndex)
        .updateOne(
          { contractId: BUTTON, consumerRepo: 'cart-b' },
          { $set: { providerVersion: 9 } },
        );
      await expect(store.consumersOf(BUTTON)).rejects.toMatchObject({ code: 'INDEX_INCONSISTENT' });
    });

    it('are rejected when a bucket holds another repo’s uses', async () => {
      for (const input of [host, cart, copyOfCart('cart-b')]) await store.saveVersion(input);
      await store.requestIndexUpdate();
      await db
        .collection(COLLECTIONS.reverseIndex)
        .updateOne(
          { contractId: BUTTON, consumerRepo: 'cart-b' },
          { $set: { consumerRepo: 'other' } },
        );
      await expect(store.consumersOf(BUTTON)).rejects.toThrow();
    });

    it('assemble nothing from nothing', () => {
      expect(assembleEntries([])).toEqual([]);
    });
  });

  describe('migration 0004', () => {
    /** A database as the previous version left it: one document per contract, a unique contractId. */
    async function previous(name: string) {
      const old = client.db(name);
      await old.dropDatabase(); // a clean start, whatever an earlier attempt left
      for (const m of MIGRATIONS.slice(0, 3)) await m.up(old);
      await old
        .collection(COLLECTIONS.reverseIndex)
        .createIndex({ contractId: 1 }, { unique: true }, {});
      await old.collection(COLLECTIONS.reverseIndex).insertOne({
        schemaVersion: 1,
        contractId: BUTTON,
        providerRepo: 'host',
        providerVersion: 1,
        kind: 'component',
        consumers: [],
        builtFromVersions: { host: 1 },
        builtAt: new Date(0),
      });
      await old.collection(COLLECTIONS.indexState).insertOne({
        _id: 'reverse_index' as never,
        schemaVersion: 1,
        requested: 4,
        served: 4,
        builtFromVersions: { host: 1 },
        reports: {},
        lockOwner: null,
        lockExpiresAt: null,
        updatedAt: new Date(0),
      });
      return old;
    }

    it('drops the old documents and key, and leaves a rebuild pending', async () => {
      const old = await previous(`${db.databaseName}-old`);
      await reverseIndexBuckets.up(old);

      expect(await old.collection(COLLECTIONS.reverseIndex).countDocuments()).toBe(0);
      const unique = (await old.collection(COLLECTIONS.reverseIndex).indexes())
        .filter((i) => i.unique === true)
        .map((i) => i.key);
      expect(unique).toEqual([{ contractId: 1, consumerRepo: 1 }]);
      expect(await old.collection(COLLECTIONS.indexState).findOne({})).toMatchObject({
        requested: 5,
        served: 4,
        builtFromVersions: {},
      });
    });

    it('does nothing the second time, and the next update rebuilds the index', async () => {
      const old = await previous(`${db.databaseName}-twice`);
      await reverseIndexBuckets.up(old);
      await reverseIndexBuckets.up(old);
      expect(await old.collection(COLLECTIONS.indexState).findOne({})).toMatchObject({
        requested: 5,
      });

      const upgraded = await BrainStore.open(old);
      await upgraded.saveVersion(host);
      await upgraded.saveVersion(cart);
      await upgraded.saveVersion(copyOfCart('cart-b'));
      await upgraded.runIndexUpdate();
      expect((await upgraded.consumersOf(BUTTON))?.consumers.length).toBeGreaterThan(0);
      // Opening the store again must not bring the old key back; with two buckets for a
      // contract it could not be built, and the store would not open.
      await BrainStore.open(old);
      const unique = (await old.collection(COLLECTIONS.reverseIndex).indexes())
        .filter((i) => i.unique === true)
        .map((i) => i.key);
      expect(unique).toEqual([{ contractId: 1, consumerRepo: 1 }]);
    });
  });
});
