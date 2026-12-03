import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import type { Checkout, CloneOptions } from '../../src/git/clone.js';
import { createPrDiffService, pinnedKey } from '../../src/review/pr-diff.js';
import { removeTrees, writeTree } from '../helpers/fixture-dir.js';
import { passthroughHosts } from '../helpers/hosts.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

const POLICY = { allowedGitHosts: ['github.com'] };
const sha = (n: number) => n.toString(16).padStart(40, '0');
const HEAD = sha(77);

// Step 4 and 5 of the PR review flow: the PR head against the pinned brain, then its consumers.
describe('PR contract diff', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let disposed: number;
  let seen: CloneOptions[];

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await removeTrees();
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('pr-diff');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    disposed = 0;
    seen = [];
    for (const repoId of ['host', 'cart'])
      await store.registerRepo({
        repoId,
        host: 'github',
        gitUrl: `https://github.com/acme/${repoId}.git`,
        trackedBranch: 'main',
      });
    // host exposes Button and Card; cart uses both of them.
    for (const [repoId, files] of [
      ['host', mfeHost(['Button', 'Card'])],
      ['cart', mfeRemote('cart', ['Button', 'Card'], true)],
    ] as const) {
      const { profile, result } = await scanFiles(repoId, files);
      await store.saveVersion({ repoId, commitSha: sha(1), stack: profile, result });
    }
    await store.requestIndexUpdate();
  });

  const pinned = { repo: 'host', headSha: HEAD, brainVersions: [{ repoId: 'host', version: 1 }] };

  /** Stands in for git: the PR head is the tree we give it. */
  const service = async (files: Record<string, string>, checkoutSha = HEAD) => {
    const dir = await writeTree(files);
    return createPrDiffService(() => Promise.resolve(store), {
      policy: POLICY,
      hosts: passthroughHosts({
        access: (repo) => ({
          url: repo.gitUrl,
          credentials: { origin: 'https://github.com', username: 'x', token: 't' },
        }),
      }).hosts,
      clone: (options): Promise<Checkout> => {
        seen.push(options);
        return Promise.resolve({
          dir,
          sha: checkoutSha,
          url: options.url,
          dispose: () => {
            disposed += 1;
            return Promise.resolve();
          },
        });
      },
    });
  };

  it('flags the consumers of a contract the PR removes', async () => {
    const result = await (await service(mfeHost(['Button']))).diff(pinned);

    expect(result.kind).toBe('compared');
    if (result.kind !== 'compared') return;
    expect(result.base).toMatchObject({ version: 1, commitSha: sha(1) });
    expect(result.headSha).toBe(HEAD);
    const removed = result.changes.filter((c) => c.change === 'removed');
    expect(removed.map((c) => c.name)).toEqual(['./ui#Card']);
    expect(removed[0]?.consumers.map((c) => [c.repo, c.verdict])).toEqual([['cart', 'breaks-now']]);
  });

  it('reads files of other repos at their pinned commits, each repo cloned once, and nothing unsafe', async () => {
    const svc = await service({ 'src/App.jsx': 'line one\nline two\n', 'big.txt': 'x' });
    const got = await svc.readPinned({ brainVersions: [{ repoId: 'cart', version: 1 }] }, [
      { repo: 'cart', path: 'src/App.jsx' },
      { repo: 'cart', path: '../etc/passwd' },
      { repo: 'cart', path: '/etc/passwd' },
      { repo: 'cart', path: 'src/missing.js' },
      // Not pinned: never cloned.
      { repo: 'host', path: 'src/App.jsx' },
    ]);
    expect([...got.keys()]).toEqual([pinnedKey('cart', 'src/App.jsx')]);
    expect(got.get(pinnedKey('cart', 'src/App.jsx'))).toBe('line one\nline two\n');
    expect(seen.map((o) => [o.url, o.ref])).toEqual([['https://github.com/acme/cart.git', sha(1)]]);
    expect(disposed).toBe(1);
  });

  it('reports no consumers hit for a change that only adds', async () => {
    const result = await (await service(mfeHost(['Button', 'Card', 'Badge']))).diff(pinned);

    expect(result.kind).toBe('compared');
    if (result.kind !== 'compared') return;
    expect(result.changes.map((c) => [c.name, c.change])).toEqual([
      ['./ui#Badge', 'added'],
      ['./ui', 'changed'],
    ]);
    expect(result.changes.every((c) => c.consumers.length === 0)).toBe(true);
  });

  describe('a PR stacked on another', () => {
    const PARENT = sha(40);
    /** A service that gives each commit its own tree, so the base and the head can differ. */
    const stackedService = async (trees: Record<string, Record<string, string>>) => {
      const dirs = new Map<string, string>();
      for (const [ref, files] of Object.entries(trees)) dirs.set(ref, await writeTree(files));
      return createPrDiffService(() => Promise.resolve(store), {
        policy: POLICY,
        hosts: passthroughHosts().hosts,
        clone: (options): Promise<Checkout> => {
          seen.push(options);
          const dir = dirs.get(options.ref ?? '');
          if (dir === undefined)
            return Promise.reject(new Error(`no tree for ${options.ref ?? ''}`));
          return Promise.resolve({
            dir,
            sha: options.ref ?? '',
            url: options.url,
            dispose: () => {
              disposed += 1;
              return Promise.resolve();
            },
          });
        },
      });
    };
    const stacked = { ...pinned, baseSha: PARENT, stackedOn: 5 };

    it('is compared with its base commit, so what the PR it is stacked on changed is not counted against it', async () => {
      // The parent PR removed Card; this PR, on top of it, adds Badge.
      const service = await stackedService({
        [PARENT]: mfeHost(['Button']),
        [HEAD]: mfeHost(['Button', 'Badge']),
      });

      const result = await service.diff(stacked);

      if (result.kind !== 'compared') throw new Error('not compared');
      expect(result.base).toEqual({ commitSha: PARENT });
      expect(result.changes.map((c) => [c.name, c.change])).toEqual([
        ['./ui#Badge', 'added'],
        ['./ui', 'changed'],
      ]);
      expect(result.delta.changed.some((c) => c.change === 'removed')).toBe(false);
    });

    it('would have been blamed for the parent’s removal if it were compared with the tracked branch', async () => {
      const service = await stackedService({ [HEAD]: mfeHost(['Button', 'Badge']) });
      const result = await service.diff(pinned);
      if (result.kind !== 'compared') throw new Error('not compared');
      expect(result.changes.filter((c) => c.change === 'removed').map((c) => c.name)).toEqual([
        './ui#Card',
      ]);
    });

    it('fetches the base first and then the head, each by its commit, and cleans up both', async () => {
      const service = await stackedService({
        [PARENT]: mfeHost(['Button']),
        [HEAD]: mfeHost(['Button']),
      });
      await service.diff(stacked);
      expect(seen.map((o) => o.ref)).toEqual([PARENT, HEAD]);
      expect(disposed).toBe(2);
    });

    it('consumers still come from the tracked branch’s brain', async () => {
      // Against its base this PR removes Button, which cart uses in the tracked brain.
      const service = await stackedService({
        [PARENT]: mfeHost(['Button', 'Card']),
        [HEAD]: mfeHost(['Card']),
      });
      const result = await service.diff(stacked);
      if (result.kind !== 'compared') throw new Error('not compared');
      const removed = result.changes.filter((c) => c.change === 'removed');
      expect(removed.map((c) => c.name)).toEqual(['./ui#Button']);
      expect(removed[0]?.consumers.map((c) => [c.repo, c.verdict])).toEqual([
        ['cart', 'breaks-now'],
      ]);
    });

    it('cleans up and fails when the base checkout is not the commit asked for', async () => {
      const mismatched = createPrDiffService(() => Promise.resolve(store), {
        policy: POLICY,
        hosts: passthroughHosts().hosts,
        clone: async (options): Promise<Checkout> => ({
          dir: await writeTree(mfeHost(['Button'])),
          sha: sha(99),
          url: options.url,
          dispose: () => {
            disposed += 1;
            return Promise.resolve();
          },
        }),
      });
      await expect(mismatched.diff(stacked)).rejects.toMatchObject({ code: 'SCAN_SHA_MISMATCH' });
      expect(disposed).toBe(1);
    });

    it('counts as added only the uses the PR adds on top of its base, not those it inherits from it', async () => {
      // Below it, cart already uses Button and Card; this PR adds a use of Gone.
      const service = await stackedService({
        [PARENT]: mfeRemote('cart', ['Button', 'Card'], true),
        [HEAD]: mfeRemote('cart', ['Button', 'Card', 'Gone'], true),
      });
      const result = await service.diff({
        repo: 'cart',
        headSha: HEAD,
        baseSha: PARENT,
        stackedOn: 5,
        brainVersions: [{ repoId: 'cart', version: 1 }],
      });
      if (result.kind !== 'compared') throw new Error('not compared');
      expect(result.delta.addedUses.map((u) => u.name)).toEqual(
        expect.not.arrayContaining(['Button', 'Card']),
      );
      expect(result.delta.addedUses.some((u) => u.name === 'Gone')).toBe(true);
    });

    it('has no baseline when the repo has no brain at all', async () => {
      const service = await stackedService({
        [PARENT]: mfeHost(['Button']),
        [HEAD]: mfeHost(['Button']),
      });
      expect(await service.diff({ ...stacked, brainVersions: [] })).toEqual({
        kind: 'no-baseline',
      });
      expect(seen).toEqual([]);
    });

    it('is an ordinary PR when it names no PR it is stacked on, whatever base commit it has', async () => {
      const ordinary = await service(mfeHost(['Button']));
      const result = await ordinary.diff({ ...pinned, baseSha: PARENT });
      if (result.kind !== 'compared') throw new Error('not compared');
      expect(result.base).toMatchObject({ version: 1, commitSha: sha(1) });
    });
  });

  describe('what the PR does to the contracts around it', () => {
    it('lists the contracts a PR in the provider repo changes, and no added use', async () => {
      const result = await (await service(mfeHost(['Button']))).diff(pinned);
      if (result.kind !== 'compared') throw new Error('not compared');

      expect(result.delta.addedUses).toEqual([]);
      expect(result.delta.changed.map((c) => [c.name, c.change, c.severity])).toEqual(
        result.changes.map((c) => [c.name, c.change, c.severity]),
      );
      expect(result.delta.changed.some((c) => c.change === 'removed')).toBe(true);
    });

    it('lists the uses a PR in a consumer repo adds, linked to what the provider exposes now', async () => {
      // host now also exposes Badge; cart's PR starts using it.
      const host = await scanFiles('host', mfeHost(['Button', 'Card', 'Badge']));
      await store.saveVersion({
        repoId: 'host',
        commitSha: sha(2),
        stack: host.profile,
        result: host.result,
      });
      const cartPinned = {
        repo: 'cart',
        headSha: HEAD,
        brainVersions: [{ repoId: 'cart', version: 1 }],
      };
      const result = await (
        await service(mfeRemote('cart', ['Button', 'Card', 'Badge'], true))
      ).diff(cartPinned);
      if (result.kind !== 'compared') throw new Error('not compared');

      expect(result.delta.changed.filter((c) => c.change === 'removed')).toEqual([]);
      expect(result.delta.addedUses).toEqual([
        expect.objectContaining({
          providerRepo: 'host',
          link: 'linked',
          target: 'host:component:./ui#Badge',
          name: 'Badge',
          path: 'src/App.jsx',
        }),
      ]);
    });

    it('lists no added use for a PR that only changes things already used', async () => {
      const cartPinned = {
        repo: 'cart',
        headSha: HEAD,
        brainVersions: [{ repoId: 'cart', version: 1 }],
      };
      const result = await (
        await service(mfeRemote('cart', ['Button', 'Card'], true))
      ).diff(cartPinned);
      if (result.kind !== 'compared') throw new Error('not compared');
      expect(result.delta.addedUses).toEqual([]);
    });
  });

  it('clones the PR head by its commit, with the host’s credentials, and cleans up', async () => {
    await (await service(mfeHost(['Button', 'Card']))).diff(pinned);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      url: 'https://github.com/acme/host.git',
      ref: HEAD,
      policy: POLICY,
      credentials: { token: 't' },
    });
    expect(disposed).toBe(1);
  });

  it('stores nothing: the PR head is not a brain version', async () => {
    await (await service(mfeHost(['Button']))).diff(pinned);

    expect(await db.collection(COLLECTIONS.brainVersions).countDocuments({ repoId: 'host' })).toBe(
      1,
    );
    expect((await store.currentVersion('host'))?.commitSha).toBe(sha(1));
  });

  it('compares against the pinned version, not a newer one', async () => {
    // A later push to the tracked branch removes Card; the run pinned version 1, which has it.
    const newer = await scanFiles('host', mfeHost(['Button']));
    await store.saveVersion({
      repoId: 'host',
      commitSha: sha(2),
      stack: newer.profile,
      result: newer.result,
    });

    const result = await (await service(mfeHost(['Button']))).diff(pinned);
    expect(result.kind === 'compared' && result.base.version).toBe(1);
    expect(result.kind === 'compared' && result.changes.map((c) => c.name)).toEqual([
      './ui#Card',
      './ui',
    ]);
  });

  it('has nothing to diff when the run pinned no version of its repo', async () => {
    const run = { ...pinned, brainVersions: [{ repoId: 'cart', version: 1 }] };
    expect(await (await service(mfeHost(['Button']))).diff(run)).toEqual({ kind: 'no-baseline' });
    expect(
      await (await service(mfeHost(['Button']))).diff({ ...run, brainVersions: undefined }),
    ).toEqual({
      kind: 'no-baseline',
    });
    expect(seen).toHaveLength(0);
  });

  it('refuses to blame the PR for an extractor upgrade', async () => {
    await db
      .collection(COLLECTIONS.brainVersions)
      .updateOne({ repoId: 'host', version: 1 }, { $set: { 'extractorVersions.react': '0.0.1' } });

    const result = await (await service(mfeHost(['Button']))).diff(pinned);
    expect(result.kind).toBe('not-comparable');
    if (result.kind === 'not-comparable') expect(result.mismatches.join()).toContain('react');
  });

  it('fails, and still cleans up, when the checkout is not the commit asked for', async () => {
    await expect((await service(mfeHost(['Button']), sha(5))).diff(pinned)).rejects.toMatchObject({
      code: 'SCAN_SHA_MISMATCH',
    });
    expect(disposed).toBe(1);
  });

  it('fails when the scan is stopped before it starts', async () => {
    await expect(
      (await service(mfeHost(['Button']))).diff(pinned, AbortSignal.abort()),
    ).rejects.toMatchObject({ code: 'SCAN_ABORTED' });
    expect(disposed).toBe(1);
  });

  describe('type-checks of the uses at risk', () => {
    const ui = (label: string) => ({
      'package.json': JSON.stringify({
        name: '@acme/ui',
        version: '1.0.0',
        main: 'dist/index.js',
        dependencies: { react: '19.1.0' },
      }),
      'src/index.tsx': `export function Button({ label }: { label: ${label} }) { return <button>{label}</button>; }\n`,
    });
    const shop = {
      'package.json': JSON.stringify({
        name: 'shop',
        dependencies: { react: '19.1.0', '@acme/ui': '^1.0.0' },
      }),
      'src/App.tsx': `import { Button } from '@acme/ui';\nexport function App() {\n  return <Button label="buy" />;\n}\n`,
    };

    it('confirms with the compiler a use the scan could only call at risk', async () => {
      await store.registerRepo({
        repoId: 'shop',
        host: 'github',
        gitUrl: 'https://github.com/acme/shop.git',
        trackedBranch: 'main',
      });
      for (const [repoId, files] of [
        ['host', ui('string')],
        ['shop', shop],
      ] as const) {
        const { profile, result } = await scanFiles(repoId, files);
        await store.saveVersion({ repoId, commitSha: sha(2), stack: profile, result });
      }
      await store.requestIndexUpdate();
      const trees = {
        base: await writeTree(ui('string')),
        head: await writeTree(ui('number')),
        shop: await writeTree(shop),
      };
      const refs: string[] = [];
      const prDiff = createPrDiffService(() => Promise.resolve(store), {
        policy: POLICY,
        hosts: passthroughHosts({ access: (repo) => ({ url: repo.gitUrl }) }).hosts,
        clone: (options): Promise<Checkout> => {
          refs.push(`${options.url.replace(/^.*\//, '')}@${options.ref ?? ''}`);
          const dir = options.url.includes('shop')
            ? trees.shop
            : options.ref === HEAD
              ? trees.head
              : trees.base;
          return Promise.resolve({
            dir,
            sha: options.ref ?? '',
            url: options.url,
            dispose: () => Promise.resolve(),
          });
        },
        typeChecks: {
          settings: () => ({
            enabled: true,
            excludeRepos: [],
            maxConsumers: 10,
            totalMs: 300_000,
            limits: { timeoutMs: 60_000, memoryMb: 512 },
          }),
        },
      });
      const result = await prDiff.diff({
        repo: 'host',
        headSha: HEAD,
        brainVersions: [
          { repoId: 'host', version: 2 },
          { repoId: 'shop', version: 1 },
        ],
      });
      expect(result.kind).toBe('compared');
      if (result.kind !== 'compared') return;
      const uses = result.changes.flatMap((c) => c.consumers.flatMap((k) => k.usages));
      expect(uses.map((u) => [u.path, u.line, u.verdict, u.verified?.by])).toEqual([
        ['src/App.tsx', 3, 'breaks-now', 'tsc'],
      ]);
      expect(result.typeChecks).toEqual({ checked: 1, confirmed: 1, notChecked: 0 });
      // The head, then the consumer at its pinned commit, then the provider's base.
      expect(refs).toEqual([`host.git@${HEAD}`, `shop.git@${sha(2)}`, `host.git@${sha(2)}`]);
    });
  });
});
