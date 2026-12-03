import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reverseIndexDocSchema, type ReverseIndexDoc } from '../../src/brain/documents.js';
import { repoClassifier } from '../../src/brain/file-classes.js';
import { buildReverseIndex } from '../../src/brain/reverse-index.js';
import { BrainStore, openOnFirstUse, type SaveVersionInput } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createImpactService } from '../../src/services/impact.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

// The Module Federation test set, onboarded in every order and with workers racing. The links
// are a function of the current versions alone (architecture: Adding a repo to an existing
// brain), so every path must end with the same index, and a PR on the host must only ever
// report the consumers that are tracked, and say how many repos are.

type Repo = 'host' | 'cart' | 'catalog' | 'account';
const REMOTES = ['cart', 'catalog', 'account'] as const;
const ALL: readonly Repo[] = ['host', ...REMOTES];
// Catalog's federation name is `remote`, not `catalog`; the linker matches on that name.
const CONTAINER = { cart: 'cart', catalog: 'remote', account: 'account' } as const;
const DECLARED = Object.values(CONTAINER);
const T = new Date('2026-10-30T10:00:00Z');

const FILES: Record<Repo, Record<string, string>> = {
  host: mfeHost(['Button', 'Card'], DECLARED),
  cart: mfeRemote('cart', ['Button'], true),
  catalog: mfeRemote('remote', ['Button', 'Card'], true),
  account: mfeRemote('account', ['Card'], true),
};
// A proposed change to the host: Button's `label` prop is renamed `text`. It breaks the remotes
// that pass `label` to Button (cart, catalog) and leaves account, which only uses Card.
const PROPOSED_HOST: Record<string, string> = {
  ...FILES.host,
  'src/ui.jsx': [
    'export function Button({ text }) { return <button>{text}</button>; }',
    'export function Card({ label }) { return <button>{label}</button>; }',
    '',
  ].join('\n'),
};
const BREAKS: readonly Repo[] = ['cart', 'catalog'];

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}

describe('onboarding order', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let scans: Record<Repo, SaveVersionInput>;
  let proposed: SaveVersionInput;
  /** The final index of every path that ran, to compare them all at the end. */
  const finals = new Map<string, unknown>();

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
    const input = async (
      repoId: Repo,
      files: Record<string, string>,
    ): Promise<SaveVersionInput> => {
      const { profile, result } = await scanFiles(repoId, files);
      return { repoId, commitSha: 'main', stack: profile, result };
    };
    scans = {
      host: await input('host', FILES.host),
      cart: await input('cart', FILES.cart),
      catalog: await input('catalog', FILES.catalog),
      account: await input('account', FILES.account),
    };
    proposed = { ...(await input('host', PROPOSED_HOST)), commitSha: 'pr' };
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  async function world(): Promise<{ db: Db; store: BrainStore }> {
    // One database for the file, emptied for each world: worlds run one after another, and a new
    // database would build its indexes again about 60 times.
    const db = client.db('onboarding');
    await emptyDatabase(db);
    return { db, store: await BrainStore.open(db) };
  }

  /** What a scan worker does: store the repo's version, then ask for an index update. */
  async function onboard(store: BrainStore, repo: Repo, jitterMs = 0): Promise<void> {
    await store.saveVersion(scans[repo]);
    if (jitterMs > 0) await new Promise((resolve) => setTimeout(resolve, jitterMs));
    await store.requestIndexUpdate();
  }

  /** An entry without its write time, which differs between runs that give equal indexes. */
  const withoutTime = (doc: ReverseIndexDoc): Omit<ReverseIndexDoc, 'builtAt'> => {
    const copy: Partial<ReverseIndexDoc> = { ...doc };
    delete copy.builtAt;
    return copy as Omit<ReverseIndexDoc, 'builtAt'>;
  };
  const content = async (db: Db): Promise<Omit<ReverseIndexDoc, 'builtAt'>[]> =>
    (
      await db
        .collection(COLLECTIONS.reverseIndex)
        .find()
        .sort({ contractId: 1, consumerRepo: 1 })
        .toArray()
    ).map((d) => withoutTime(reverseIndexDocSchema.parse(d)));

  /** Everything that must hold once the given repos are tracked and their updates are done. */
  async function expectConsistent(db: Db, store: BrainStore, tracked: readonly Repo[]) {
    const sorted = [...tracked].sort();
    const versions = await store.currentVersions();
    // No existing repo got a new brain version because another one arrived.
    expect(versions.map((v) => [v.repoId, v.version])).toEqual(sorted.map((r) => [r, 1]));

    // The index is exactly what a rebuild from scratch gives, and it knows what it was built from.
    const scratch = buildReverseIndex(versions, T, repoClassifier(versions)).docs.map(
      (doc) => JSON.parse(JSON.stringify(withoutTime(doc))) as unknown,
    );
    expect(JSON.parse(JSON.stringify(await content(db)))).toEqual(scratch);
    expect(await store.indexBuiltFrom()).toEqual(Object.fromEntries(sorted.map((r) => [r, 1])));
    expect(await store.indexState()).toMatchObject({ lockOwner: null });
    const state = await store.indexState();
    expect(state?.requested).toBe(state?.served);

    if (tracked.includes('host')) await expectHostPr(store, tracked);
  }

  /** A PR on the host, at this point of the onboarding. */
  async function expectHostPr(store: BrainStore, tracked: readonly Repo[]) {
    const report = await createImpactService(() => Promise.resolve(store)).find({ repoId: 'host' });
    if (!report.comparable) throw new Error('the host versions should be comparable');
    const trackedRemotes = REMOTES.filter((r) => tracked.includes(r));
    const flagged = [...new Set(report.changes.flatMap((c) => c.consumers.map((k) => k.repo)))];

    // Only tracked consumers are reported, and all of those that the change breaks.
    expect(flagged.sort()).toEqual(trackedRemotes.filter((r) => BREAKS.includes(r)));
    expect(report.verdict).toBe(flagged.length > 0 ? 'breaks-now' : 'safe');
    // It says how many repos are tracked, and which of them use the host.
    expect(report.coverage.trackedRepos).toEqual([...tracked].sort());
    expect(report.coverage.consumerRepos).toEqual([...trackedRemotes].sort());
    // A `safe` result with nothing tracked to check is always flagged as such.
    const codes = report.warnings.map((w) => w.code);
    expect(codes.includes('NO_CONSUMERS_TRACKED')).toBe(trackedRemotes.length === 0);
    // The remotes still missing are named by their federation name.
    const missing = REMOTES.filter((r) => !tracked.includes(r)).map((r) => CONTAINER[r]);
    expect(report.coverage.unresolvedRemotes.map((u) => u.container)).toEqual([...missing].sort());
    expect(codes.includes('UNRESOLVED_REMOTES')).toBe(missing.length > 0);
  }

  const orders = permutations(ALL);
  const label = (order: readonly string[]) => order.join(' → ');

  it.each(orders.map((o) => [label(o), o] as const))(
    'one at a time: %s',
    async (_name, order) => {
      const { db, store } = await world();
      const tracked: Repo[] = [];
      for (const repo of order) {
        await onboard(store, repo);
        tracked.push(repo);
        if (repo === 'host') await store.saveVersion(proposed, { makeCurrent: false });
        await expectConsistent(db, store, tracked);
      }
      finals.set(label(order), await content(db));
    },
    30_000,
  );

  it('host first, then cart, then catalog and account racing', async () => {
    for (let rep = 0; rep < 6; rep += 1) {
      const { db, store } = await world();
      await onboard(store, 'host');
      await store.saveVersion(proposed, { makeCurrent: false });
      await expectConsistent(db, store, ['host']);
      await onboard(store, 'cart');
      await expectConsistent(db, store, ['host', 'cart']);

      // Two workers finishing together, with a different gap between saving and asking each time.
      await Promise.all([
        onboard(store, 'catalog', rep % 4),
        onboard(store, 'account', (rep * 3) % 4),
      ]);
      await expectConsistent(db, store, [...ALL]);
      if (rep === 0) finals.set('racing: host, cart, then catalog + account', await content(db));
    }
  }, 60_000);

  it('all four at once, in several interleavings', async () => {
    for (let rep = 0; rep < 6; rep += 1) {
      const { db, store } = await world();
      await Promise.all(ALL.map((repo, i) => onboard(store, repo, (rep + i * 2) % 5)));
      await store.saveVersion(proposed, { makeCurrent: false });
      await expectConsistent(db, store, [...ALL]);
      if (rep === 0) finals.set('all at once', await content(db));
    }
  }, 60_000);

  // The racing runs above finish in milliseconds and rarely land in the dangerous window, so
  // here the second repo's scan is placed there on purpose. The updater is paused at each of the
  // two points where a scan finishing would be lost if the rules were broken: between its two
  // reads, and after its work is done but before it commits.
  const SEAMS = ['betweenReads', 'beforeCommit'] as const;
  const pairs = ALL.flatMap((first) =>
    ALL.filter((r) => r !== first).map((second) => [first, second] as const),
  );

  it.each(
    pairs.flatMap(([a, b]) =>
      SEAMS.map((seam) => [`${a} is updating, ${b} finishes at ${seam}`, a, b, seam] as const),
    ),
  )(
    'a scan finishing mid-update is not lost: %s',
    async (_name, first, second, seam) => {
      const { db, store } = await world();
      const others = ALL.filter((r) => r !== first && r !== second);
      for (const repo of others) await onboard(store, repo);

      await store.saveVersion(scans[first]);
      let reached = (): void => undefined;
      const paused = new Promise<void>((resolve) => (reached = resolve));
      let open = (): void => undefined;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const running = store.requestIndexUpdate({
        [seam]: async (pass: number) => {
          if (pass !== 1) return;
          reached();
          await gate;
        },
      });
      await paused;

      // The second repo's scan finishes and asks for an update while the first is mid-way.
      await store.saveVersion(scans[second]);
      expect((await store.requestIndexUpdate()).ran).toBe(false);
      open();

      // The running update noticed, went round again, and nothing was lost.
      expect((await running).passes).toBe(2);
      await store.saveVersion(proposed, { makeCurrent: false });
      await expectConsistent(db, store, [...ALL]);
    },
    30_000,
  );

  it('adding the same repos through one shared store handle gives the same index too', async () => {
    // A worker pool shares one process-wide handle; the lazily opened one the hub uses.
    const { db } = await world();
    const store = await openOnFirstUse(db)();
    await Promise.all(ALL.map((repo) => onboard(store, repo)));
    await store.saveVersion(proposed, { makeCurrent: false });
    await expectConsistent(db, store, [...ALL]);
  });

  it('ends with the identical index on every path', () => {
    // 24 orders, plus the racing and the all-at-once runs.
    expect(finals.size).toBe(24 + 2);
    const [first, ...rest] = [...finals.values()];
    expect(Array.isArray(first) && first.length).toBeGreaterThan(0);
    for (const other of rest) expect(other).toEqual(first);
  });
});
