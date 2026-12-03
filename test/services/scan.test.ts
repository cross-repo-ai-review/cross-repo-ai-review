import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import type { Checkout, CloneOptions } from '../../src/git/clone.js';
import { GitCloneFailedError } from '../../src/git/errors.js';
import { GitHubAppNotInstalledError } from '../../src/hosts/errors.js';
import { GitHosts } from '../../src/hosts/registry.js';
import { createScanService, scanDirectory } from '../../src/services/scan.js';
import { removeTrees, writeTree } from '../helpers/fixture-dir.js';
import { passthroughHosts } from '../helpers/hosts.js';
import { mfeHost } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

const POLICY = { allowedGitHosts: ['github.com'] };
const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const key = { repoId: 'host', sha: SHA, type: 'full' } as const;

describe('scan service', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let dir: string;
  let disposed: number;
  let seen: CloneOptions[];

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
    dir = await writeTree(mfeHost(['Button', 'Card'], ['cart']));
  }, 180_000);

  afterAll(async () => {
    await removeTrees();
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('scan');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    disposed = 0;
    seen = [];
    await store.registerRepo({
      repoId: 'host',
      host: 'github',
      gitUrl: 'https://github.com/acme/host.git',
      trackedBranch: 'main',
    });
  });

  /** Stands in for git: hands out the fixture directory as the commit that was asked for. */
  const checkoutOf =
    (sha?: string) =>
    (options: CloneOptions): Promise<Checkout> => {
      seen.push(options);
      return Promise.resolve({
        dir,
        sha: sha ?? options.ref ?? '',
        url: options.url,
        dispose: () => {
          disposed += 1;
          return Promise.resolve();
        },
      });
    };
  const service = (clone = checkoutOf()) =>
    createScanService(() => Promise.resolve(store), {
      policy: POLICY,
      hosts: passthroughHosts().hosts,
      clone,
    });

  it('scans the commit, stores it as the current version, and updates the index', async () => {
    const outcome = await service().scan(key);

    expect(outcome).toMatchObject({ version: 1, created: true, index: { ran: true } });
    expect(outcome.counts.exposes).toBeGreaterThan(0);
    const current = await store.currentVersion('host');
    expect(current).toMatchObject({ commitSha: SHA, version: 1 });
    expect(current?.exposes).toHaveLength(outcome.counts.exposes);
    expect(await store.indexBuiltFrom()).toEqual({ host: 1 });
    expect(disposed).toBe(1);
  });

  it('clones the commit from the repo’s registered URL, under the host policy', async () => {
    await service().scan(key);
    expect(seen).toEqual([{ url: 'https://github.com/acme/host.git', ref: SHA, policy: POLICY }]);
  });

  describe('through the repo’s git host', () => {
    it('clones the URL the adapter gives, with the short-lived credentials it gives', async () => {
      const credentials = {
        origin: 'https://github.com',
        username: 'x-access-token',
        token: 'ghs_example',
      };
      const { hosts, calls } = passthroughHosts({
        access: () => ({ url: 'https://github.com/acme/canonical.git', credentials }),
      });
      await createScanService(() => Promise.resolve(store), {
        policy: POLICY,
        hosts,
        clone: checkoutOf(),
      }).scan(key);

      expect(calls).toEqual([
        { repoId: 'host', gitUrl: 'https://github.com/acme/host.git', trackedBranch: 'main' },
      ]);
      expect(seen).toEqual([
        { url: 'https://github.com/acme/canonical.git', ref: SHA, policy: POLICY, credentials },
      ]);
    });

    it('asks for access before the brain is locked, so a refusal leaves it untouched', async () => {
      let stateWhileAsking: unknown = 'never asked';
      const asking = new GitHosts([
        {
          id: 'github',
          assertRepoUrl: () => undefined,
          headOf: () => Promise.resolve(SHA),
          cloneAccess: async (repo) => {
            stateWhileAsking = await store.getBrain(repo.repoId);
            throw new GitHubAppNotInstalledError('acme', 'host');
          },
        },
      ]);
      await expect(
        createScanService(() => Promise.resolve(store), {
          policy: POLICY,
          hosts: asking,
          clone: checkoutOf(),
        }).scan(key),
      ).rejects.toMatchObject({ code: 'GITHUB_APP_NOT_INSTALLED' });

      expect(stateWhileAsking).toBeUndefined();
      expect(seen).toHaveLength(0);
      expect(await db.collection(COLLECTIONS.brains).countDocuments()).toBe(0);
    });

    it('says so for a repo whose host has no adapter, and clones nothing', async () => {
      await store.registerRepo({
        repoId: 'dev',
        host: 'local',
        gitUrl: '/repos/dev',
        trackedBranch: 'main',
      });
      await expect(service().scan({ ...key, repoId: 'dev' })).rejects.toMatchObject({
        code: 'SCAN_HOST_UNSUPPORTED',
      });
      expect(seen).toHaveLength(0);
    });
  });

  it('shows the brain as updating, with the commit, while it scans', async () => {
    let during: unknown;
    await service(async (options) => {
      during = await store.getBrain('host');
      return checkoutOf()(options);
    }).scan(key);
    expect(during).toMatchObject({ state: 'updating', targetSha: SHA });
    expect(await store.getBrain('host')).toMatchObject({ state: 'fresh', currentVersion: 1 });
  });

  it('is safe to run again: the same scan is stored once', async () => {
    await service().scan(key);
    const again = await service().scan(key);
    expect(again).toMatchObject({ version: 1, created: false });
    expect(await db.collection(COLLECTIONS.brainVersions).countDocuments()).toBe(1);
  });

  it('scans a later commit as the next version', async () => {
    await service().scan(key);
    const next = await service().scan({ ...key, sha: OTHER });
    expect(next).toMatchObject({ version: 2, created: true });
    expect((await store.currentVersion('host'))?.commitSha).toBe(OTHER);
  });

  describe('stores nothing and says why when', () => {
    it('the repo is not registered', async () => {
      await expect(service().scan({ ...key, repoId: 'nope' })).rejects.toMatchObject({
        code: 'SCAN_REPO_NOT_FOUND',
      });
      expect(seen).toHaveLength(0);
      expect(await db.collection(COLLECTIONS.brains).countDocuments()).toBe(0);
    });

    it('the repo is switched off', async () => {
      await store.registerRepo({
        repoId: 'host',
        host: 'github',
        gitUrl: 'https://github.com/acme/host.git',
        trackedBranch: 'main',
        enabled: false,
      });
      await expect(service().scan(key)).rejects.toMatchObject({ code: 'SCAN_REPO_DISABLED' });
      expect(seen).toHaveLength(0);
    });

    it('git hands back another commit than the one asked for', async () => {
      await expect(service(checkoutOf(OTHER)).scan(key)).rejects.toMatchObject({
        code: 'SCAN_SHA_MISMATCH',
      });
      expect(await store.currentVersion('host')).toBeUndefined();
      expect(disposed).toBe(1);
    });

    it('the clone fails, leaving the brain stale for the retry rather than stuck updating', async () => {
      const failing = () => Promise.reject(new GitCloneFailedError('u', 'network'));
      await expect(service(failing).scan(key)).rejects.toMatchObject({ code: 'GIT_CLONE_FAILED' });
      expect(await store.getBrain('host')).toMatchObject({ state: 'stale', lockOwner: null });
      // And the next scan is not locked out.
      await expect(service().scan(key)).resolves.toMatchObject({ version: 1 });
    });

    it('the job is stopped before the scan is stored', async () => {
      const stop = new AbortController();
      const clone = (options: CloneOptions) => {
        stop.abort();
        return checkoutOf()(options);
      };
      await expect(service(clone).scan(key, stop.signal)).rejects.toMatchObject({
        code: 'SCAN_ABORTED',
      });
      expect(await db.collection(COLLECTIONS.brainVersions).countDocuments()).toBe(0);
      expect(disposed).toBe(1);
    });

    it('the job is stopped while the scan is running, so its late result is not stored', async () => {
      const stop = new AbortController();
      const stopsMidScan = createScanService(() => Promise.resolve(store), {
        policy: POLICY,
        hosts: passthroughHosts().hosts,
        clone: checkoutOf(),
        scanTree: async (repoId, scanned) => {
          const result = await scanDirectory(repoId, scanned);
          stop.abort();
          return result;
        },
      });
      await expect(stopsMidScan.scan(key, stop.signal)).rejects.toMatchObject({
        code: 'SCAN_ABORTED',
      });
      expect(await db.collection(COLLECTIONS.brainVersions).countDocuments()).toBe(0);
      expect(await store.currentVersion('host')).toBeUndefined();
      expect(disposed).toBe(1);
    });

    it('the repo’s stored URL is on a host that is no longer allowed', async () => {
      await store.registerRepo({
        repoId: 'host',
        host: 'github',
        gitUrl: 'https://evil.example/acme/host.git',
        trackedBranch: 'main',
      });
      // The real clone function refuses before git runs, so this needs no network.
      const real = createScanService(() => Promise.resolve(store), {
        policy: POLICY,
        hosts: passthroughHosts().hosts,
      });
      await expect(real.scan(key)).rejects.toMatchObject({ code: 'GIT_URL_REJECTED' });
    });
  });

  it('waits its turn when another worker is scanning the same repo', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    // Wait until the other worker really holds the lock: starting its update is not the same as
    // having the lock, and on a busy machine the scan below could otherwise take the lock first.
    let entered = (): void => undefined;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const other = store.updateBrain('host', { targetSha: OTHER }, () => {
      entered();
      return held;
    });
    await inside;
    await expect(service().scan(key)).rejects.toMatchObject({ code: 'BRAIN_LOCKED' });
    expect(seen).toHaveLength(0);
    release();
    await other;
    await expect(service().scan(key)).resolves.toMatchObject({ version: 1 });
  });
});
