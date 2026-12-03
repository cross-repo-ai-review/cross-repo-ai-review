import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { reverseIndexDocSchema, type ReverseIndexDoc } from '../../src/brain/documents.js';
import { repoClassifier } from '../../src/brain/file-classes.js';
import { buildReverseIndex, entryHashOf } from '../../src/brain/reverse-index.js';
import { BrainStore } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

const T0 = new Date('2026-10-30T10:00:00Z');
const T1 = new Date('2026-10-30T11:00:00Z');
const DECLARED = ['cart', 'remote', 'account'];

// A real single-node replica set: the index is written in transactions and guarded by a lock.
// A test that repeats its work several times gets more time than the 10 seconds every test gets.
const LOOPED_TEST_TIMEOUT = 60_000;

describe('reverse index updater', () => {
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
    db = client.db('index');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
  });

  /** The repos of the Module Federation test set, as files. Catalog's federation name is `remote`. */
  const REPOS: Record<string, () => Record<string, string>> = {
    host: () => mfeHost(['Button', 'Card'], DECLARED),
    cart: () => mfeRemote('cart', ['Button'], true),
    catalog: () => mfeRemote('remote', ['Button', 'Card'], true),
    account: () => mfeRemote('account', ['Card'], true),
  };

  async function track(repoId: string, files = REPOS[repoId]?.(), commitSha = 'main') {
    if (files === undefined) throw new Error(`no files for ${repoId}`);
    const { profile, result } = await scanFiles(repoId, files);
    return store.saveVersion({ repoId, commitSha, stack: profile, result });
  }

  /** Index buckets (one per contract and consumer repo) as stored, read back through the schema. */
  const entries = async (): Promise<ReverseIndexDoc[]> =>
    (
      await db
        .collection(COLLECTIONS.reverseIndex)
        .find()
        .sort({ contractId: 1, consumerRepo: 1 })
        .toArray()
    ).map((d) => reverseIndexDocSchema.parse(d));
  const bucket = (docs: ReverseIndexDoc[], contractId: string, consumerRepo: string) =>
    docs.find((e) => e.contractId === contractId && e.consumerRepo === consumerRepo);
  /** The same without the write time, which differs between runs that give equal indexes. */
  const content = async (): Promise<Omit<ReverseIndexDoc, 'builtAt'>[]> =>
    (await entries()).map((doc) => {
      const copy: Partial<ReverseIndexDoc> = { ...doc };
      delete copy.builtAt;
      return copy as Omit<ReverseIndexDoc, 'builtAt'>;
    });

  it('records where the index stands even when it has no entries, with the first link report', async () => {
    await track('host');
    const result = await store.requestIndexUpdate();
    expect(result).toMatchObject({
      ran: true,
      passes: 1,
      written: { upserted: 0, deleted: 0, unchanged: 0 },
    });
    expect(await entries()).toEqual([]);

    // Nothing is indexed, yet the index knows it was built from host v1: staleness is detectable.
    expect(await store.indexBuiltFrom()).toEqual({ host: 1 });
    expect(await store.indexState()).toMatchObject({ requested: 1, served: 1, lockOwner: null });
    expect(result.reports).toEqual([
      {
        repoId: 'host',
        version: 1,
        uses: [],
        usedBy: [],
        references: expect.objectContaining({ linked: 0 }) as unknown,
        unresolvedRemotes: ['account', 'cart', 'remote'],
      },
    ]);
  });

  it('writes only the entries that differ when a repo is added, and reports the new repo', async () => {
    await track('host');
    await track('account');
    await store.requestIndexUpdate({ now: () => T0 });
    const before = await entries();
    expect(before.map((e) => e.contractId)).toContain('host:component:./ui#Card');

    await track('cart');
    const result = await store.requestIndexUpdate({ now: () => T1 });
    const after = await entries();

    // Card is used by account only: cart's arrival leaves its bucket exactly as it was.
    const card = (docs: typeof before) => bucket(docs, 'host:component:./ui#Card', 'account');
    expect(card(after)).toEqual(card(before));
    expect(card(after)?.builtAt).toEqual(T0);
    // Button gained a consumer: cart's bucket is new, and account's is untouched.
    const button = bucket(after, 'host:component:./ui#Button', 'cart');
    expect(button?.builtAt).toEqual(T1);
    expect([...new Set(button?.consumers.map((c) => c.repo))]).toEqual(['cart']);
    for (const b of before) expect(bucket(after, b.contractId, b.consumerRepo)).toEqual(b);
    // Exactly the new repo's buckets were written, and nothing else.
    expect(result.written.upserted).toBe(after.filter((e) => e.consumerRepo === 'cart').length);
    expect(result.written.unchanged).toBeGreaterThan(0);
    expect(result.written.upserted + result.written.unchanged).toBe(after.length);
    expect(result.written.deleted).toBe(0);

    // The new repo's link report; host's stored report now lists cart as a user.
    expect(result.reports.map((r) => [r.repoId, r.uses])).toEqual([['cart', ['host']]]);
    expect((await store.indexState())?.reports.host).toMatchObject({ usedBy: ['account', 'cart'] });
  });

  it('removes the entries of contracts nobody uses any more', async () => {
    await track('host');
    await track('cart');
    await store.requestIndexUpdate();
    expect(await content()).toContainEqual(
      expect.objectContaining({ contractId: 'host:component:./ui#Button' }),
    );

    await track('cart', mfeRemote('cart', ['Card'], true), 'next');
    const result = await store.requestIndexUpdate();
    expect(result.written.deleted).toBeGreaterThan(0);
    const ids = (await content()).map((e) => e.contractId);
    expect(ids).not.toContain('host:component:./ui#Button');
    expect(ids).toContain('host:component:./ui#Card');
  });

  it(
    'gives the same index however repos are added, and the same as a full rebuild',
    async () => {
      const orders = [
        ['host', 'cart', 'catalog', 'account'],
        ['account', 'catalog', 'cart', 'host'],
        ['catalog', 'host', 'account', 'cart'],
      ];
      const results: unknown[] = [];
      for (const [i, order] of orders.entries()) {
        db = client.db(`index-orders-${i}`);
        store = await BrainStore.open(db);
        for (const repo of order) {
          await track(repo);
          await store.requestIndexUpdate();
        }
        results.push(await content());
      }
      // All at once, with a single update at the end.
      db = client.db('index-orders-all');
      store = await BrainStore.open(db);
      for (const repo of orders[0] ?? []) await track(repo);
      await store.requestIndexUpdate();
      results.push(await content());

      expect([
        ...new Set((results[0] as { contractId: string }[]).map((e) => e.contractId)),
      ]).toEqual([
        'host:component:./ui#Button',
        'host:component:./ui#Card',
        'host:federation-module:./ui',
      ]);
      for (const r of results) expect(r).toEqual(results[0]);
      // And it is exactly what a from-scratch computation gives.
      const scratch = buildReverseIndex(
        await store.currentVersions(),
        T0,
        repoClassifier(await store.currentVersions()),
      ).docs;
      expect(await content()).toEqual(
        scratch.map((doc) => {
          const copy: Partial<ReverseIndexDoc> = { ...doc };
          delete copy.builtAt;
          return copy;
        }),
      );
      // Builds the index in four databases and compares them: slow when the machine is busy.
    },
    LOOPED_TEST_TIMEOUT,
  );

  it('does not lose a scan that finishes while an update is running', async () => {
    await track('host');
    await track('catalog');
    let entered = (): void => undefined;
    const reachedCommit = new Promise<void>((resolve) => (entered = resolve));
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));

    const first = store.requestIndexUpdate({
      beforeCommit: async (pass) => {
        if (pass !== 1) return;
        entered();
        await gate;
      },
    });
    await reachedCommit;

    // The first update has read host and catalog only. Account's scan now finishes and asks.
    await track('account');
    const second = await store.requestIndexUpdate();
    expect(second.ran).toBe(false);
    open();

    const done = await first;
    // The first update noticed the extra request and went round again.
    expect(done.passes).toBe(2);
    expect(await store.indexBuiltFrom()).toEqual({ account: 1, catalog: 1, host: 1 });
    const card = await store.consumersOf('host:component:./ui#Card');
    expect([...new Set(card?.consumers.map((c) => c.repo))]).toEqual(['account', 'catalog']);
    expect(await store.indexState()).toMatchObject({ requested: 2, served: 2, lockOwner: null });
  });

  it('stops an updater that stalled past its lock, so it cannot overwrite the one that took over', async () => {
    await track('host');
    await track('cart');
    let entered = (): void => undefined;
    const reachedCommit = new Promise<void>((resolve) => (entered = resolve));
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));

    const stalled = store.requestIndexUpdate({
      workerId: 'stalled',
      beforeCommit: async () => {
        entered();
        await gate;
      },
    });
    const outcome = stalled.then(
      () => 'finished',
      (error: unknown) => (error as { code?: string }).code,
    );
    await reachedCommit;

    // Account arrives and the stalled updater's lock expires; another updater finishes the job.
    await track('account');
    await db
      .collection(COLLECTIONS.indexState)
      .updateOne({ _id: 'reverse_index' as never }, { $set: { lockExpiresAt: new Date(0) } });
    const takeover = await store.requestIndexUpdate({ workerId: 'new' });
    expect(takeover.ran).toBe(true);
    const good = await content();
    expect(good.flatMap((e) => e.consumers.map((c) => c.repo))).toContain('account');

    // The stalled updater wakes up holding a view without account, and is refused.
    open();
    expect(await outcome).toBe('INDEX_UPDATE_LOST');
    expect(await content()).toEqual(good);
    expect(await store.indexBuiltFrom()).toEqual({ account: 1, cart: 1, host: 1 });
  });

  it('picks the work up after an updater died holding the lock', async () => {
    await track('host');
    await track('cart');
    await db.collection(COLLECTIONS.indexState).insertOne({
      _id: 'reverse_index' as never,
      schemaVersion: 1,
      requested: 0,
      served: 0,
      builtFromVersions: {},
      reports: {},
      lockOwner: 'dead-worker',
      lockExpiresAt: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
    });

    // While the dead worker's lock is live, the request is counted but nothing runs.
    expect((await store.requestIndexUpdate()).ran).toBe(false);
    expect(await entries()).toEqual([]);
    expect(await store.indexState()).toMatchObject({ requested: 1, served: 0 });
    // The rebuild refuses rather than wait.
    await expect(store.rebuildReverseIndex()).rejects.toMatchObject({ code: 'INDEX_BUSY' });

    await db
      .collection(COLLECTIONS.indexState)
      .updateOne({ _id: 'reverse_index' as never }, { $set: { lockExpiresAt: new Date(0) } });
    const swept = await store.runIndexUpdate();
    expect(swept).toMatchObject({ ran: true, passes: 1 });
    expect((await entries()).length).toBeGreaterThan(0);
    // The refused rebuild was counted too; both requests are served by the one update.
    expect(await store.indexState()).toMatchObject({ requested: 2, served: 2, lockOwner: null });
  });

  it('skips the work when no version changed, and a forced rebuild repairs a damaged index', async () => {
    await track('host');
    await track('cart');
    await store.requestIndexUpdate();
    const good = await content();

    const idle = await store.requestIndexUpdate();
    expect(idle).toMatchObject({ ran: true, passes: 1, written: { upserted: 0, deleted: 0 } });
    expect(idle.build).toBeUndefined();

    // Damage the index behind the updater's back: a normal update cannot know.
    await db
      .collection(COLLECTIONS.reverseIndex)
      .deleteOne({ contractId: 'host:component:./ui#Button' });
    await store.requestIndexUpdate();
    expect(await content()).not.toEqual(good);

    const rebuilt = await store.rebuildReverseIndex();
    expect(rebuilt.docs.length).toBe(good.length);
    expect(await content()).toEqual(good);
  });

  it('serves concurrent requests with one update at a time and ends with the full index', async () => {
    for (const repo of ['host', 'cart', 'catalog', 'account']) await track(repo);
    const results = await Promise.all(Array.from({ length: 6 }, () => store.requestIndexUpdate()));
    expect(results.some((r) => r.ran)).toBe(true);
    expect(await store.indexState()).toMatchObject({ requested: 6, served: 6, lockOwner: null });
    expect(await store.indexBuiltFrom()).toEqual({ account: 1, cart: 1, catalog: 1, host: 1 });
    const scratch = buildReverseIndex(
      await store.currentVersions(),
      T0,
      repoClassifier(await store.currentVersions()),
    ).docs;
    expect((await content()).length).toBe(scratch.length);
  });

  it('stores the edges of the transitive index, and an index built without them gains them in one pass', async () => {
    for (const repo of ['host', 'cart', 'catalog', 'account']) await track(repo);
    await store.requestIndexUpdate({ now: () => T0 });
    const fresh = await entries();
    const withEdges = fresh.filter((d) => d.consumers.some((c) => c.wraps !== undefined));
    expect(withEdges.length).toBeGreaterThan(0);
    // cart exposes `App` through `./App` from the file where it uses Button.
    const wrapped = bucket(fresh, 'host:component:./ui#Button', 'cart')?.consumers.flatMap(
      (c) => c.wraps ?? [],
    );
    expect([...new Set(wrapped)]).toEqual(['cart:component:./App#App']);

    // An index written before the edges existed: no `wraps`, and the hashes of that time.
    const coll = db.collection(COLLECTIONS.reverseIndex);
    for (const doc of fresh) {
      const old: ReverseIndexDoc = {
        ...doc,
        consumers: doc.consumers.map((c) => {
          const copy: Partial<typeof c> = { ...c };
          delete copy.wraps;
          return copy as typeof c;
        }),
      };
      await coll.replaceOne(
        { contractId: doc.contractId, consumerRepo: doc.consumerRepo },
        { ...old, entryHash: entryHashOf(old) },
      );
    }
    // Nothing changed in any repo, so only the repair pass (the nightly one) looks again.
    const result = await store.requestIndexUpdate({ now: () => T1, force: true });
    expect(result.written.upserted).toBe(withEdges.length);
    expect(result.written.upserted + result.written.unchanged).toBe(fresh.length);
    expect(await content()).toEqual(
      fresh.map((d) => {
        const copy: Partial<ReverseIndexDoc> = { ...d };
        delete copy.builtAt;
        return copy;
      }),
    );
    // Nothing changed since: nothing is written again.
    expect((await store.requestIndexUpdate()).written.upserted).toBe(0);
  });
});
