import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createPasswordHasher } from '../../src/users/password.js';
import { UserStore } from '../../src/users/store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const hasher = createPasswordHasher({ N: 2 ** 10, r: 8, p: 1 });

describe('user accounts', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: UserStore;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('users');
    await emptyDatabase(db);
    await runMigrations(db);
    store = new UserStore(db, { now: () => new Date('2026-11-10T10:00:00Z') });
  });

  describe('the default account', () => {
    it('is created on a hub with no accounts, as an admin who must change the password', async () => {
      expect(await store.ensureDefaultAdmin(hasher)).toBe(true);
      const admin = await store.findByUsername('admin');
      expect(admin).toMatchObject({
        username: 'admin',
        role: 'admin',
        enabled: true,
        mustChangePassword: true,
        createdBy: 'system',
      });
      expect(admin?.email).toBeUndefined();
      expect(await hasher.verify('admin', admin?.passwordHash ?? '')).toBe(true);
    });

    it('is never stored with the password in the clear', async () => {
      await store.ensureDefaultAdmin(hasher);
      const doc = await db.collection('users').findOne({ username: 'admin' });
      expect(doc?.passwordHash).toMatch(/^scrypt\$/);
      expect(doc?.passwordHash).not.toContain('admin');
    });

    it('is not created when any account exists, even if no admin does', async () => {
      await db.collection('users').insertOne({
        schemaVersion: 1,
        username: 'viewer@acme.com',
        role: 'viewer',
        enabled: true,
        passwordHash: 'x',
        mustChangePassword: false,
        createdBy: 'someone',
        createdAt: new Date(),
      });
      expect(await store.ensureDefaultAdmin(hasher)).toBe(false);
      expect(await store.findByUsername('admin')).toBeUndefined();
    });

    it('is created once when several hubs start together', async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, () => store.ensureDefaultAdmin(hasher)),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await db.collection('users').countDocuments()).toBe(1);
    });

    it('is not created again at the next start', async () => {
      await store.ensureDefaultAdmin(hasher);
      expect(await store.ensureDefaultAdmin(hasher)).toBe(false);
    });

    it('is reported pending until its password is changed', async () => {
      expect(await store.defaultAdminPending()).toBe(false);
      await store.ensureDefaultAdmin(hasher);
      expect(await store.defaultAdminPending()).toBe(true);
      const admin = await store.findByUsername('admin');
      await store.setChosenPassword(admin?.id ?? '', await hasher.hash('a new password 12'));
      expect(await store.defaultAdminPending()).toBe(false);
    });
  });

  describe('finding people', () => {
    beforeEach(async () => {
      await store.ensureDefaultAdmin(hasher);
    });

    it('matches the username without regard to case or surrounding spaces', async () => {
      expect((await store.findByUsername('  ADMIN '))?.username).toBe('admin');
    });

    it('finds by id, and says nothing for an id that is not one', async () => {
      const admin = await store.findByUsername('admin');
      expect((await store.findById(admin?.id ?? ''))?.username).toBe('admin');
      for (const id of ['', 'nope', '123', 'z'.repeat(24), '0'.repeat(24)])
        expect(await store.findById(id), id).toBeUndefined();
    });

    it('has a unique index on the username', async () => {
      const indexes = await db.collection('users').indexes();
      expect(indexes.find((i) => i.key.username === 1)?.unique).toBe(true);
    });
  });

  describe('choosing a password', () => {
    it('clears the must-change state and the temporary expiry, and notes when', async () => {
      await store.ensureDefaultAdmin(hasher);
      const admin = await store.findByUsername('admin');
      await db
        .collection('users')
        .updateOne({ username: 'admin' }, { $set: { tempPasswordExpiresAt: new Date() } });
      const hash = await hasher.hash('a new password 12');
      await store.setChosenPassword(admin?.id ?? '', hash);
      const after = await store.findByUsername('admin');
      expect(after).toMatchObject({ mustChangePassword: false, passwordHash: hash });
      expect(after?.tempPasswordExpiresAt).toBeUndefined();
      expect(after?.passwordChangedAt).toEqual(new Date('2026-11-10T10:00:00Z'));
    });

    it('records a sign-in, and a rehash when one is given', async () => {
      await store.ensureDefaultAdmin(hasher);
      const admin = await store.findByUsername('admin');
      await store.recordSignIn(admin?.id ?? '');
      expect((await store.findByUsername('admin'))?.lastSignInAt).toEqual(
        new Date('2026-11-10T10:00:00Z'),
      );
      await store.recordSignIn(admin?.id ?? '', 'scrypt$1024$8$1$c2FsdA==$a2V5');
      expect((await store.findByUsername('admin'))?.passwordHash).toBe(
        'scrypt$1024$8$1$c2FsdA==$a2V5',
      );
    });
  });
});
