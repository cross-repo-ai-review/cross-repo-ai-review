import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { GitRepoUrlUnsupportedError } from '../../src/hosts/errors.js';
import { GitHosts } from '../../src/hosts/registry.js';
import { createRegistryService, type RegistryService } from '../../src/services/registry.js';
import { emptyDatabase } from '../helpers/mongo.js';

const POLICY = { allowedGitHosts: ['github.com', 'gitlab.com'] };
const HOST = {
  repoId: 'host',
  gitUrl: 'https://github.com/acme/host.git',
  trackedBranch: 'main',
};

describe('registry service', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let registry: RegistryService;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('registry');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    registry = createRegistryService(() => Promise.resolve(store), { policy: POLICY });
  });

  const count = () => db.collection(COLLECTIONS.repos).countDocuments();
  const raw = (repoId: string) => db.collection(COLLECTIONS.repos).findOne({ repoId });

  it('registers a repo on the github adapter by default', async () => {
    const repo = await registry.register(HOST);
    expect(repo).toMatchObject({ ...HOST, host: 'github', enabled: true });
    expect(repo.reviewPromptUrl).toBeUndefined();
    expect(await store.getRepo('host')).toEqual(repo);
  });

  it('updates a repo that is registered again, keeping its review prompt unless a new one is given', async () => {
    const prompt = 'https://example.com/prompts/review.md';
    await registry.register({ ...HOST, reviewPromptUrl: prompt });
    const moved = await registry.register({ ...HOST, trackedBranch: 'release' });
    expect(moved).toMatchObject({ trackedBranch: 'release', reviewPromptUrl: prompt });

    const changed = await registry.register({
      ...HOST,
      reviewPromptUrl: 'https://example.com/prompts/other.md',
    });
    expect(changed.reviewPromptUrl).toBe('https://example.com/prompts/other.md');
    expect(await count()).toBe(1);
  });

  it('keeps code of a repo local only when an admin says so, and a repo is not local-only by default', async () => {
    const created = await registry.register(HOST);
    expect(created.localOnly).toBe(false);

    expect((await registry.update('host', { localOnly: true })).localOnly).toBe(true);
    expect((await store.getRepo('host'))?.localOnly).toBe(true);
    // Registering it again, or changing something else, does not loosen it.
    await registry.register({ ...HOST, trackedBranch: 'develop' });
    await registry.update('host', { enabled: false });
    expect((await store.getRepo('host'))?.localOnly).toBe(true);

    expect((await registry.update('host', { localOnly: false })).localOnly).toBe(false);
  });

  it('reads a repo stored before the flag existed as not local-only', async () => {
    await registry.register(HOST);
    await db
      .collection(COLLECTIONS.repos)
      .updateOne({ repoId: 'host' }, { $unset: { localOnly: '' } });
    expect((await store.getRepo('host'))?.localOnly).toBe(false);
  });

  it('stores the prompt URL in its normal form', async () => {
    const repo = await registry.register({
      ...HOST,
      reviewPromptUrl: 'https://Example.COM/a/../p.md',
    });
    expect(repo.reviewPromptUrl).toBe('https://example.com/p.md');
  });

  describe('refuses, and stores nothing, for', () => {
    it.each([
      ['a repo id with a colon', { repoId: 'a:b' }],
      ['a repo id with a hash', { repoId: 'a#b' }],
      ['a repo id with a slash', { repoId: 'acme/host' }],
      ['a repo id that climbs', { repoId: '..' }],
      ['a repo id that starts with a dot', { repoId: '.hidden' }],
      ['a repo id that starts with a dash', { repoId: '-x' }],
      ['an empty repo id', { repoId: '' }],
      ['a repo id of 101 characters', { repoId: 'x'.repeat(101) }],
      ['a host with no adapter', { host: 'gitlab' }],
      ['a host that is not an id', { host: 'Git Hub' }],
    ])('%s', async (_name, change) => {
      await expect(registry.register({ ...HOST, ...change })).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
      expect(await count()).toBe(0);
    });

    it.each([
      ['a git host that is not allowed', { gitUrl: 'https://evil.example/acme/host.git' }],
      ['a look-alike host', { gitUrl: 'https://github.com.evil.example/acme/host.git' }],
      ['credentials in the URL', { gitUrl: 'https://token@github.com/acme/host.git' }],
      ['a plain http URL', { gitUrl: 'http://github.com/acme/host.git' }],
      ['a local path', { gitUrl: '/srv/repos/host' }],
      ['a branch git would read as an option', { trackedBranch: '--upload-pack=x' }],
    ])('%s', async (_name, change) => {
      await expect(registry.register({ ...HOST, ...change })).rejects.toMatchObject({
        code: 'GIT_URL_REJECTED',
      });
      expect(await count()).toBe(0);
    });

    it.each([
      'http://example.com/p.md',
      'https://localhost/p.md',
      'https://169.254.169.254/latest/meta-data/',
      'https://user:pw@example.com/p.md',
    ])('the review prompt URL %s', async (reviewPromptUrl) => {
      await expect(registry.register({ ...HOST, reviewPromptUrl })).rejects.toMatchObject({
        code: 'PROMPT_URL_REJECTED',
      });
      expect(await count()).toBe(0);
    });
  });

  it('takes more git hosts when the operator allows them and an adapter exists', async () => {
    const more = createRegistryService(() => Promise.resolve(store), {
      policy: POLICY,
      knownHosts: ['github', 'gitlab'],
    });
    const repo = await more.register({
      ...HOST,
      repoId: 'billing',
      host: 'gitlab',
      gitUrl: 'git@gitlab.com:acme/billing.git',
    });
    expect(repo).toMatchObject({ host: 'gitlab', gitUrl: 'git@gitlab.com:acme/billing.git' });
    // A known adapter does not make its hosts allowed: that is the operator's setting.
    await expect(
      more.register({
        ...HOST,
        repoId: 'x',
        host: 'gitlab',
        gitUrl: 'https://gitlab.corp/acme/x.git',
      }),
    ).rejects.toMatchObject({ code: 'GIT_URL_REJECTED' });
  });

  describe('with git host adapters', () => {
    const adapter = (id: string, accepts: string) => ({
      id,
      assertRepoUrl: (gitUrl: string) => {
        if (!gitUrl.startsWith(accepts)) throw new GitRepoUrlUnsupportedError('not on this host');
      },
      cloneAccess: () => Promise.reject(new Error('not used')),
      headOf: () => Promise.reject(new Error('not used')),
    });
    const withHosts = () =>
      createRegistryService(() => Promise.resolve(store), {
        policy: { allowedGitHosts: ['github.com', 'gitlab.com'] },
        hosts: new GitHosts([adapter('github', 'https://github.com/')]),
      });

    it('lets the repo’s own host check its URL, and stores nothing when it refuses', async () => {
      await expect(
        withHosts().register({ ...HOST, gitUrl: 'https://gitlab.com/acme/host.git' }),
      ).rejects.toMatchObject({ code: 'GIT_REPO_URL_UNSUPPORTED' });
      expect(await count()).toBe(0);
      await expect(withHosts().register(HOST)).resolves.toMatchObject({ host: 'github' });
    });

    it('allows exactly the hosts that have an adapter', async () => {
      await expect(withHosts().register({ ...HOST, host: 'gitlab' })).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
      expect(await count()).toBe(0);
    });
  });

  describe('the review prompt', () => {
    it('is set, replaced, and cleared when the repo has none (the field is gone, not empty)', async () => {
      await registry.register(HOST);
      const set = await registry.setReviewPrompt('host', 'https://example.com/p.md');
      expect(set.reviewPromptUrl).toBe('https://example.com/p.md');
      const replaced = await registry.setReviewPrompt('host', 'https://example.com/q.md');
      expect(replaced.reviewPromptUrl).toBe('https://example.com/q.md');

      const cleared = await registry.setReviewPrompt('host', null);
      expect(cleared.reviewPromptUrl).toBeUndefined();
      expect(await raw('host')).not.toHaveProperty('reviewPromptUrl');
      expect(cleared.trackedBranch).toBe('main');
    });

    it('is refused when it points inside the network, and the stored one stays', async () => {
      await registry.register({ ...HOST, reviewPromptUrl: 'https://example.com/p.md' });
      await expect(registry.setReviewPrompt('host', 'https://10.0.0.5/p.md')).rejects.toMatchObject(
        {
          code: 'PROMPT_URL_REJECTED',
        },
      );
      expect((await store.getRepo('host'))?.reviewPromptUrl).toBe('https://example.com/p.md');
    });

    it('cannot be set on a repo that is not registered', async () => {
      await expect(
        registry.setReviewPrompt('nope', 'https://example.com/p.md'),
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
      await expect(registry.setReviewPrompt('nope', null)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(await count()).toBe(0);
    });
  });

  describe('create', () => {
    it('registers a repo that is new, with the checks of register', async () => {
      const repo = await registry.create(HOST);
      expect(repo).toMatchObject({ ...HOST, host: 'github', enabled: true });
      await expect(registry.create({ ...HOST, repoId: 'bad/id' })).rejects.toBeDefined();
      await expect(
        registry.create({ ...HOST, repoId: 'x', gitUrl: 'https://evil.example/a/b.git' }),
      ).rejects.toMatchObject({ code: 'GIT_URL_REJECTED' });
      expect(await count()).toBe(1);
    });

    it('does not replace a repo that exists, as register does', async () => {
      await registry.create(HOST);
      await expect(registry.create({ ...HOST, trackedBranch: 'release' })).rejects.toMatchObject({
        code: 'REPO_EXISTS',
      });
      expect((await store.getRepo('host'))?.trackedBranch).toBe('main');
    });
  });

  describe('update', () => {
    const prompt = 'https://example.com/prompts/review.md';
    beforeEach(async () => {
      await registry.create({ ...HOST, reviewPromptUrl: prompt });
    });

    it('is not found for a repo that is not registered, whatever is changed', async () => {
      for (const patch of [
        { enabled: false },
        { gitUrl: 'https://github.com/acme/other.git' },
        { trackedBranch: 'dev' },
        { reviewPromptUrl: null },
      ])
        await expect(registry.update('ghost', patch)).rejects.toMatchObject({
          code: 'REPO_NOT_FOUND',
          status: 404,
        });
      expect(await count()).toBe(1);
    });

    it('needs at least one field', async () => {
      await expect(registry.update('host', {})).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
      await expect(registry.update('host', { enabled: undefined })).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
    });

    it('checks what is changed as register does, and changes nothing when a check fails', async () => {
      const before = await store.getRepo('host');
      for (const [patch, code] of [
        [{ gitUrl: 'https://evil.example/a/b.git' }, 'GIT_URL_REJECTED'],
        [{ gitUrl: 'https://user:pw@github.com/a/b.git' }, 'GIT_URL_REJECTED'],
        [{ trackedBranch: '--bad' }, 'GIT_URL_REJECTED'],
        [{ reviewPromptUrl: 'https://10.0.0.1/p.md' }, 'PROMPT_URL_REJECTED'],
        [{ reviewPromptUrl: 'http://example.com/p.md' }, 'PROMPT_URL_REJECTED'],
      ] as const)
        await expect(registry.update('host', patch)).rejects.toMatchObject({ code });
      expect(await store.getRepo('host')).toEqual(before);
    });

    it("applies the host adapter's rules to a new URL", async () => {
      const adapters = new GitHosts([
        {
          id: 'github',
          assertRepoUrl: (url) => {
            if (!url.endsWith('.git')) throw new GitRepoUrlUnsupportedError('must end in .git');
          },
          cloneAccess: () => Promise.reject(new Error('unused')),
          headOf: () => Promise.reject(new Error('unused')),
        },
      ]);
      const strict = createRegistryService(() => Promise.resolve(store), {
        policy: POLICY,
        hosts: adapters,
      });
      await expect(
        strict.update('host', { gitUrl: 'https://github.com/acme/new' }),
      ).rejects.toMatchObject({ code: 'GIT_REPO_URL_UNSUPPORTED' });
      expect(
        (await strict.update('host', { gitUrl: 'https://github.com/acme/new.git' })).gitUrl,
      ).toBe('https://github.com/acme/new.git');
      // With an adapter present the URL is checked against the repo's host, so the repo must be looked up first.
      await expect(
        strict.update('ghost', { gitUrl: 'https://github.com/acme/new.git' }),
      ).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
    });

    it('changes only what is given, and can switch off and on, set and remove the prompt', async () => {
      expect(await registry.update('host', { enabled: false })).toMatchObject({
        enabled: false,
        trackedBranch: 'main',
        reviewPromptUrl: prompt,
      });
      expect(
        await registry.update('host', {
          enabled: true,
          reviewPromptUrl: null,
          trackedBranch: 'dev',
        }),
      ).toMatchObject({ enabled: true, trackedBranch: 'dev' });
      expect((await store.getRepo('host'))?.reviewPromptUrl).toBeUndefined();
      expect(
        (await registry.update('host', { reviewPromptUrl: 'https://example.com/b.md' }))
          .reviewPromptUrl,
      ).toBe('https://example.com/b.md');
    });
  });

  describe('the store underneath', () => {
    it('will not write a repo id that could break a contract id', async () => {
      await expect(
        store.registerRepo({ ...HOST, repoId: 'a:b', host: 'github' }),
      ).rejects.toThrow();
      expect(await count()).toBe(0);
    });

    it('reads a repo registered before adapters existed as a local one', async () => {
      await db.collection(COLLECTIONS.repos).insertOne({
        schemaVersion: 1,
        repoId: 'old',
        gitUrl: '/repos/old',
        trackedBranch: 'main',
        enabled: true,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      });
      expect(await store.getRepo('old')).toMatchObject({ host: 'local' });
    });
  });
});
