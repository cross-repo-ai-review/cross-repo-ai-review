import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RepoExistsError } from '../../src/brain/errors.js';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { emptyDatabase } from '../helpers/mongo.js';

const HOST = {
  repoId: 'host',
  host: 'github',
  gitUrl: 'https://github.com/acme/host.git',
  trackedBranch: 'main',
};
const T0 = new Date('2026-11-01T10:00:00Z');
const T1 = new Date('2026-11-01T11:00:00Z');

describe('creating and changing repos', () => {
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
    db = client.db('repo-writes');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
  });

  describe('createRepo', () => {
    it('stores a repo that is enabled unless said otherwise', async () => {
      expect(await store.createRepo(HOST, T0)).toMatchObject({
        ...HOST,
        enabled: true,
        createdAt: T0,
        updatedAt: T0,
      });
      expect((await store.createRepo({ ...HOST, repoId: 'off', enabled: false }, T0)).enabled).toBe(
        false,
      );
      expect(await store.getRepo('host')).toMatchObject(HOST);
    });

    it('fails on a repo that exists and leaves it exactly as it was', async () => {
      await store.createRepo({ ...HOST, reviewPromptUrl: 'https://example.com/p.md' }, T0);
      const before = await store.getRepo('host');
      await expect(
        store.createRepo({ ...HOST, gitUrl: 'https://github.com/acme/other.git' }, T1),
      ).rejects.toBeInstanceOf(RepoExistsError);
      expect(await store.getRepo('host')).toEqual(before);
    });

    it('refuses a repo that is malformed before writing', async () => {
      await expect(store.createRepo({ ...HOST, repoId: '../x' }, T0)).rejects.toThrow();
      await expect(store.createRepo({ ...HOST, gitUrl: '' }, T0)).rejects.toThrow();
      expect(await db.collection('repos').countDocuments()).toBe(0);
    });

    it('does not turn another error into "exists"', async () => {
      const closed = createMongoClient(replSet.getUri());
      const other = await BrainStore.open(closed.db('x'));
      await closed.close();
      await expect(other.createRepo(HOST, T0)).rejects.not.toBeInstanceOf(RepoExistsError);
    });
  });

  describe('updateRepo', () => {
    beforeEach(async () => {
      await store.createRepo({ ...HOST, reviewPromptUrl: 'https://example.com/p.md' }, T0);
    });

    it('changes the fields given and nothing else, and moves updatedAt', async () => {
      const repo = await store.updateRepo('host', { trackedBranch: 'develop' }, T1);
      expect(repo).toMatchObject({
        ...HOST,
        trackedBranch: 'develop',
        enabled: true,
        reviewPromptUrl: 'https://example.com/p.md',
        createdAt: T0,
        updatedAt: T1,
      });
    });

    it('sets each field', async () => {
      const repo = await store.updateRepo(
        'host',
        {
          gitUrl: 'https://github.com/acme/new.git',
          trackedBranch: 'dev',
          enabled: false,
          reviewPromptUrl: 'https://example.com/q.md',
        },
        T1,
      );
      expect(repo).toMatchObject({
        gitUrl: 'https://github.com/acme/new.git',
        trackedBranch: 'dev',
        enabled: false,
        reviewPromptUrl: 'https://example.com/q.md',
      });
    });

    it('removes the review prompt with null and keeps it when the field is absent', async () => {
      await store.updateRepo('host', { enabled: false }, T1);
      expect((await store.getRepo('host'))?.reviewPromptUrl).toBe('https://example.com/p.md');
      await store.updateRepo('host', { reviewPromptUrl: null }, T1);
      const stored = await db.collection('repos').findOne({ repoId: 'host' });
      expect(stored).not.toHaveProperty('reviewPromptUrl');
      expect(await store.getRepo('host')).not.toHaveProperty('reviewPromptUrl');
    });

    it('can switch a repo off and on', async () => {
      expect((await store.updateRepo('host', { enabled: false }, T1))?.enabled).toBe(false);
      expect((await store.updateRepo('host', { enabled: true }, T1))?.enabled).toBe(true);
    });

    it('is undefined for a repo that is not registered, and creates nothing', async () => {
      expect(await store.updateRepo('ghost', { enabled: false }, T1)).toBeUndefined();
      expect(await db.collection('repos').countDocuments({ repoId: 'ghost' })).toBe(0);
    });

    it.each([
      ['an empty URL', { gitUrl: '' }],
      ['a URL that is too long', { gitUrl: 'x'.repeat(2_001) }],
      ['an empty branch', { trackedBranch: '' }],
      ['a branch that is too long', { trackedBranch: 'b'.repeat(501) }],
      ['an empty prompt', { reviewPromptUrl: '' }],
    ])('refuses %s before writing', async (_name, patch) => {
      const before = await store.getRepo('host');
      await expect(store.updateRepo('host', patch, T1)).rejects.toThrow();
      expect(await store.getRepo('host')).toEqual(before);
    });

    it('does not change the host or the id', async () => {
      const patch = { host: 'gitlab', repoId: 'other' } as never;
      await store.updateRepo('host', patch, T1);
      expect(await store.getRepo('host')).toMatchObject({ host: 'github', repoId: 'host' });
    });
  });
});
