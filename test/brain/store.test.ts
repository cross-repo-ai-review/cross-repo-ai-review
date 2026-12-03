import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore, type SaveVersionInput } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

// A real single-node replica set, so the reverse-index transaction runs as in production.
describe('BrainStore against a replica set', () => {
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
    db = client.db('brain');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
  });

  async function scanInput(
    repoId: string,
    files: Record<string, string>,
    commitSha = 'a1',
  ): Promise<SaveVersionInput> {
    const { profile, result } = await scanFiles(repoId, files);
    return {
      repoId,
      commitSha,
      stack: profile,
      result,
      scannedAt: new Date('2026-10-29T10:00:00Z'),
    };
  }

  it('creates its indexes idempotently', async () => {
    await BrainStore.open(db);
    const unique = async (name: string) =>
      (await db.collection(name).indexes()).filter((i) => i.unique === true).map((i) => i.key);
    expect(await unique(COLLECTIONS.repos)).toEqual([{ repoId: 1 }]);
    expect(await unique(COLLECTIONS.brainVersions)).toEqual([{ repoId: 1, version: -1 }]);
    expect(await unique(COLLECTIONS.brainEntries)).toEqual([
      { repoId: 1, version: 1, writeId: 1, section: 1, seq: 1 },
    ]);
    expect(await unique(COLLECTIONS.reverseIndex)).toEqual([{ contractId: 1, consumerRepo: 1 }]);
  });

  describe('the name index of a version', () => {
    const names = () => db.collection(COLLECTIONS.nameIndex);
    const withNames = (input: SaveVersionInput, cut = false): SaveVersionInput => ({
      ...input,
      result: {
        ...input.result,
        names: {
          names: new Map([
            ['customerId', { places: [{ path: 'src/a.ts', line: 3 }], more: true }],
            ['emptyName', { places: [], more: false }],
          ]),
          cut,
        },
      },
    });

    it('stores the names with the version, one document per name, and none for an empty one', async () => {
      const saved = await store.saveVersion(
        withNames(await scanInput('host', mfeHost(['Button']))),
      );
      const docs = await names
        .call(undefined)
        .find({}, { projection: { _id: 0 } })
        .toArray();
      expect(docs).toEqual([
        {
          repoId: 'host',
          version: saved.version,
          token: 'customerId',
          places: [{ path: 'src/a.ts', line: 3 }],
          more: true,
        },
      ]);
      expect((await store.getVersion('host', saved.version))?.namesCut).toBeUndefined();
    });

    it('marks a version whose index was cut short', async () => {
      const saved = await store.saveVersion(
        withNames(await scanInput('host', mfeHost(['Button'])), true),
      );
      expect((await store.getVersion('host', saved.version))?.namesCut).toBe(true);
    });

    it('gives a version stored again its names when it has none, and does not double them', async () => {
      const input = await scanInput('host', mfeHost(['Button']));
      const first = await store.saveVersion(input);
      expect(await names.call(undefined).countDocuments()).toBe(0);
      const again = await store.saveVersion(withNames(input));
      expect(again).toMatchObject({ version: first.version, created: false });
      expect(await names.call(undefined).countDocuments()).toBe(1);
      await store.saveVersion(withNames(input));
      expect(await names.call(undefined).countDocuments()).toBe(1);
    });
  });

  it('registers a repo once and keeps when it was created', async () => {
    const first = await store.registerRepo(
      {
        repoId: 'host',
        host: 'github',
        gitUrl: 'https://github.com/acme/host.git',
        trackedBranch: 'main',
      },
      new Date('2026-10-01T00:00:00Z'),
    );
    const again = await store.registerRepo(
      {
        repoId: 'host',
        host: 'github',
        gitUrl: 'https://github.com/acme/host.git',
        trackedBranch: 'release',
      },
      new Date('2026-10-02T00:00:00Z'),
    );
    expect(again).toMatchObject({ trackedBranch: 'release', enabled: true, schemaVersion: 1 });
    expect(again.createdAt).toEqual(first.createdAt);
    expect(again.updatedAt).toEqual(new Date('2026-10-02T00:00:00Z'));
    expect(await db.collection(COLLECTIONS.repos).countDocuments()).toBe(1);
  });

  it('stores scans as numbered versions, reads them back unchanged, and skips a repeat', async () => {
    await store.registerRepo({
      repoId: 'host',
      host: 'local',
      gitUrl: '/repos/host',
      trackedBranch: 'main',
    });
    const input = await scanInput('host', mfeHost(['Button']));
    expect(await store.saveVersion(input)).toEqual({ version: 1, created: true });
    expect(await store.saveVersion(input)).toEqual({ version: 1, created: false });

    const stored = await store.getVersion('host', 1);
    expect(stored?.exposes).toEqual(input.result.exposes);
    expect(stored?.consumes).toEqual(input.result.consumes);
    expect((await store.getRepo('host'))?.stack).toEqual(input.stack);

    const changed = await scanInput('host', mfeHost(['Button', 'Card']), 'b2');
    expect(await store.saveVersion(changed)).toEqual({ version: 2, created: true });
    expect((await store.latestVersion('host'))?.commitSha).toBe('b2');
    expect((await store.getVersion('host', 1))?.commitSha).toBe('a1');
  });

  it('lets concurrent saves through one at a time, and tells the others the brain is locked', async () => {
    const inputs = await Promise.all(
      ['Button', 'Card', 'Input', 'Badge'].map((c, i) => scanInput('host', mfeHost([c]), `c${i}`)),
    );
    const results = await Promise.allSettled(inputs.map((i) => store.saveVersion(i)));
    const saved = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    for (const r of results)
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'BRAIN_LOCKED' });
    expect(saved.length).toBeGreaterThanOrEqual(1);
    // Whoever got through wrote contiguous version numbers, and the pointer is on the last.
    expect(saved.map((s) => s.version).sort()).toEqual(saved.map((_, i) => i + 1));
    expect(await db.collection(COLLECTIONS.brainVersions).countDocuments()).toBe(saved.length);
    expect((await store.getBrain('host'))?.currentVersion).toBe(saved.length);
  });

  it('stores the file classes, keeps old versions readable without them, and changes the hash', async () => {
    await store.registerRepo({
      repoId: 'host',
      host: 'local',
      gitUrl: '/repos/host',
      trackedBranch: 'main',
    });
    const input = await scanInput('host', mfeHost(['Button']));
    // A scan saved before the counts existed has none.
    const { fileClasses } = input.result;
    const { exposes, consumes, problems, extractorVersions, parserVersions } = input.result;
    const older = { exposes, consumes, problems, extractorVersions, parserVersions };
    expect(fileClasses).toBeDefined();
    expect(await store.saveVersion({ ...input, result: older })).toEqual({
      version: 1,
      created: true,
    });
    expect((await store.getVersion('host', 1))?.fileClasses).toBeUndefined();

    expect((await store.getVersion('host', 1))?.scanCoverage).toBeUndefined();

    // The same scan with its counts is new content, so it is a new version.
    expect(await store.saveVersion(input)).toEqual({ version: 2, created: true });
    expect((await store.getVersion('host', 2))?.fileClasses).toEqual(fileClasses);
    expect((await store.getVersion('host', 2))?.scanCoverage).toEqual(input.result.scanCoverage);
    expect(await store.saveVersion(input)).toEqual({ version: 2, created: false });
  });

  it('stores the end-to-end directories only when there are some, so other repos keep their hash', async () => {
    await store.registerRepo({
      repoId: 'host',
      host: 'local',
      gitUrl: '/repos/host',
      trackedBranch: 'main',
    });
    const input = await scanInput('host', mfeHost(['Button']));
    expect(await store.saveVersion({ ...input, result: { ...input.result, e2eDirs: [] } })).toEqual(
      {
        version: 1,
        created: true,
      },
    );
    // An empty list is the same content as none, so saving either is the same version.
    expect(await store.saveVersion(input)).toEqual({ version: 1, created: false });
    expect((await store.getVersion('host', 1))?.e2eDirs).toBeUndefined();

    const withDirs = {
      ...input,
      result: { ...input.result, e2eDirs: ['apps/web/e2e', 'integration'] },
    };
    expect(await store.saveVersion(withDirs)).toEqual({ version: 2, created: true });
    expect((await store.getVersion('host', 2))?.e2eDirs).toEqual(['apps/web/e2e', 'integration']);
    expect((await store.currentHeaders()).map((h) => h.e2eDirs)).toEqual([
      ['apps/web/e2e', 'integration'],
    ]);
    expect(await store.saveVersion(withDirs)).toEqual({ version: 2, created: false });
  });

  it('stores the identity only when the repo declares one, so other repos keep their hash', async () => {
    await store.registerRepo({
      repoId: 'host',
      host: 'local',
      gitUrl: '/repos/host',
      trackedBranch: 'main',
    });
    const input = await scanInput('host', mfeHost(['Button']));
    expect(await store.saveVersion(input)).toEqual({ version: 1, created: true });
    expect((await store.getVersion('host', 1))?.identity).toBeUndefined();

    const identity = {
      urls: ['https://catalog.internal.example.com'],
      envVars: ['CATALOG_BASE_URL'],
      databases: [],
    };
    const declared = { ...input, result: { ...input.result, identity } };
    expect(await store.saveVersion(declared)).toEqual({ version: 2, created: true });
    expect((await store.getVersion('host', 2))?.identity).toEqual(identity);
    expect((await store.currentHeaders()).map((h) => h.identity)).toEqual([identity]);
    expect(await store.saveVersion(declared)).toEqual({ version: 2, created: false });
  });

  it('saves the same scan once, however often it is saved', async () => {
    const c = await scanInput('host', mfeHost(['Input']), 'c3');
    expect(await store.saveVersion(c)).toEqual({ version: 1, created: true });
    expect(await store.saveVersion(c)).toEqual({ version: 1, created: false });
    expect(await store.saveVersion(c)).toEqual({ version: 1, created: false });
    expect(await db.collection(COLLECTIONS.brainVersions).countDocuments()).toBe(1);
  });

  it('builds "who uses" from the current version of every repo', async () => {
    await store.saveVersion(await scanInput('host', mfeHost(['Button', 'Card'])));
    await store.saveVersion(await scanInput('cart', mfeRemote('cart', ['Button'])));
    await store.saveVersion(await scanInput('account', mfeRemote('account', ['Button', 'Card'])));

    const build = await store.rebuildReverseIndex(new Date('2026-10-29T11:00:00Z'));
    expect(build.builtFromVersions).toEqual({ account: 1, cart: 1, host: 1 });

    const button = await store.consumersOf('host:component:./ui#Button');
    expect(button).toMatchObject({ providerRepo: 'host', providerVersion: 1, kind: 'component' });
    const reactUses = button?.consumers.filter((c) => c.producedBy.startsWith('react'));
    expect(reactUses?.map((c) => [c.repo, c.version, c.usages[0]?.location])).toEqual([
      ['account', 1, { path: 'src/App.jsx', line: 2 }],
      ['cart', 1, { path: 'src/App.jsx', line: 2 }],
    ]);
    expect(
      (await store.consumersOf('host:component:./ui#Card'))?.consumers.map((c) => c.repo),
    ).toContain('account');

    // Cart stops using Button: a rebuild drops it and records cart's new version.
    await store.saveVersion(await scanInput('cart', mfeRemote('cart', ['Card']), 'b2'));
    const rebuilt = await store.rebuildReverseIndex();
    expect(rebuilt.builtFromVersions).toEqual({ account: 1, cart: 2, host: 1 });
    const after = await store.consumersOf('host:component:./ui#Button');
    expect([...new Set(after?.consumers.map((c) => c.repo))]).toEqual(['account']);
  });

  it('refuses a scan for a repo id that could break a contract id, and writes nothing', async () => {
    const input = await scanInput('host', mfeHost(['Button']));
    await expect(store.saveVersion({ ...input, repoId: 'host:evil#x' })).rejects.toThrow();
    expect(await db.collection(COLLECTIONS.brainVersions).countDocuments()).toBe(0);
    expect(await db.collection(COLLECTIONS.brainEntries).countDocuments()).toBe(0);
    expect(await db.collection(COLLECTIONS.brains).countDocuments()).toBe(0);
  });

  it('refuses one contract over the 16 MB document limit and writes nothing', async () => {
    const input = await scanInput('host', mfeHost(['Button']));
    const [first] = input.result.exposes;
    if (first === undefined) throw new Error('fixture exposes nothing');
    const huge = { ...first, signature: { blob: 'x'.repeat(17 * 1024 * 1024) } };
    await expect(
      store.saveVersion({ ...input, result: { ...input.result, exposes: [huge] } }),
    ).rejects.toMatchObject({ code: 'BRAIN_TOO_LARGE' });
    expect(await db.collection(COLLECTIONS.brainVersions).countDocuments()).toBe(0);
    expect(await db.collection(COLLECTIONS.brainEntries).countDocuments()).toBe(0);
  });

  it('rejects a stored document that does not match its schema', async () => {
    await db
      .collection(COLLECTIONS.brainVersions)
      .insertOne({ schemaVersion: 99, repoId: 'odd', version: 1 });
    await expect(store.latestVersion('odd')).rejects.toThrow();
  });
});
